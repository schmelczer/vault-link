import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { present } from "./vault-helpers";
import { Vault } from "../src/storage";
import { encoder } from "../src/files";
import { patchProperty, readNote, type Property } from "../src/frontmatter";
import { editCell } from "../src/property-index";
import {
    columnsFor,
    folderView,
    inView,
    query,
    readBase,
    serializeBase,
    type Row
} from "../src/base";

const status: Property = {
    name: "status",
    type: "select",
    options: ["Ready", "Done"],
    value: "Ready"
};

test("typed properties round-trip alongside the original Markdown and comments", () => {
    const body = "\uFEFF# Tasks\r\n\r\n- [ ] [[Plan]]\r\n";
    const fields: Property[] = [
        status,
        { name: "owner", type: "text", value: "[[Person]]", options: [] },
        { name: "estimate", type: "number", value: -2.25, options: [] },
        {
            name: "tags",
            type: "multi",
            value: ["01", "a: b", "true"],
            options: ["01", "a: b", "true"]
        },
        { name: "due", type: "date", value: "2026-02-28", options: [] },
        { name: "ready", type: "checkbox", value: false, options: [] },
        { name: "empty date", type: "date", value: null, options: [] },
        { name: "true", type: "text", value: "01234", options: [] }
    ];

    let text = body;

    for (const field of fields) {
        text = patchProperty(text, field.name, field);
    }

    assert.deepEqual(readNote(text).fields, fields);
    assert.doesNotMatch(text, /(?<!\r)\n/u);

    for (const field of fields) {
        text = patchProperty(text, field.name);
    }

    assert.equal(text, body);

    const header =
        "---\r\n# heading\r\nnested:\r\n  a: 42\r\nname: 'Alice' # owner\r\npercent: 30 # progress\r\n---\r\n";
    const next = patchProperty(header + "Note", "percent", {
        name: "percent",
        value: 45,
        type: "number",
        options: []
    });

    assert.equal(next, header.replace("30", "45") + "Note");
    assert.deepEqual(readNote(next).unsupported, ["nested"]);
    assert.throws(() => patchProperty(next, "nested", status));
    assert.throws(() =>
        patchProperty(next, "percent", { ...status, name: "name" })
    );
});

test("an edit handles empty properties and block lists without removing neighbouring keys", () => {
    const original =
        "---\ntags:\n- red\n- green\nempty: # keep\ntext: unchanged\n---\nBody\n";
    const one = patchProperty(original, "tags", {
        name: "tags",
        value: ["blue"],
        type: "multi",
        options: []
    });

    const two = patchProperty(one, "empty", {
        name: "new",
        value: "ready",
        type: "text",
        options: []
    });

    assert.match(two, /new: ready # keep\ntext: unchanged\n---\nBody\n$/u);
    assert.deepEqual(readNote(two).fields[0]?.value, ["blue"]);
    assert.equal(
        patchProperty(two, "tags"),
        "---\nnew: ready # keep\ntext: unchanged\n---\nBody\n"
    );
});

test("invalid frontmatter and duplicate keys never get rewritten from the grid", () => {
    for (const text of [
        "---\nbroken: [\n---\nText",
        "---\nstatus: a\nstatus: b\n---\nText",
        "---\nstatus: missing delimiter"
    ]) {
        assert.ok(readNote(text).error !== undefined);
        assert.throws(() => patchProperty(text, "status", status));
    }
});

test("saving and reopening a filtered table survives moving the folder and preserves column order", () => {
    const view = folderView("Projects");

    view.columns = [
        { name: status.name, type: status.type, options: status.options },
        { name: "Story points", type: "number", options: [] }
    ];
    view.order = ["Story points", "status"];

    view.filters = [
        { key: "status", op: "==", value: "Ready" },
        { key: "Story points", op: ">", value: "2" },
        { key: "", op: "contains", value: 'A "quote"' }
    ];
    view.sort = "Story points";
    view.descending = true;

    const text = serializeBase(view, "Projects");
    assert.deepEqual(readBase(text, "Projects"), [view]);

    const [moved] = readBase(text, "Archive");

    assert.equal(serializeBase(moved, "Archive"), text);
    assert.ok(inView(moved, "Archive/A.md"));
    assert.ok(!inView(moved, "Archive/Other/A.md"));
    assert.ok(!inView(moved, "Archive/Other.txt"));
    assert.ok(!inView(moved, "Projects/Old.md"));
    assert.throws(
        () => readBase("filters: file.unknown()\nviews: [{type: table}]", ""),
        /Unsupported filter/u
    );

    const [external] = readBase(
        'filters: file.inFolder("Books")\nviews:\n  - type: table\n    order: [file.name, note.author]\n    filters: status != "done"\n  - type: kanban\n',
        ""
    );

    assert.ok(inView(external, "Books/2026/Title.md"));
    assert.deepEqual(external.order, ["author"]);
    assert.deepEqual(external.filters, [
        { key: "status", op: "!=", value: "done" }
    ]);
});

test("the property index follows creates, moves, edits and deletion and refuses stale cell writes", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const initial = await vault.create(
        "Work/First.md",
        encoder.encode("---\npoints: 11\n---\nOne")
    );

    await vault.create(
        "Work/Second.markdown",
        encoder.encode("---\npoints: 2\n---\nTwo")
    );

    await vault.create("Work/Other.txt", encoder.encode("ignored"));

    const view = folderView("Work");

    const read = async (): Promise<Row[]> =>
        vault.properties.rows(vault.files, view, new AbortController().signal);

    const rows = await read();

    assert.equal(rows.length, 2);
    assert.equal(columnsFor(rows, [])[0]?.type, "number");

    view.sort = "points";
    assert.equal(query(rows, view)[0]?.entry.path, "Work/Second.markdown");

    view.filters = [{ key: "points", op: ">", value: "3" }];
    assert.equal(query(rows, view).length, 1);

    await editCell(vault, initial, status);
    assert.equal((await read())[0]?.fields[1]?.value, "Ready");

    await vault.writeIfUnchanged(
        initial.path,
        present(await vault.read(initial.path)).content,
        {
            content: encoder.encode("---\nstatus: Done\n---\nRemote")
        }
    );

    await assert.rejects(editCell(vault, initial, status));
    assert.equal((await read())[0]?.fields[0]?.value, "Done");

    await vault.renameIfUnchanged(initial.path, "Outside.md", {
        localId: initial.id
    });
    assert.equal((await read()).length, 1);

    await vault.deleteSelection([
        present(vault.entryAtPath("Work/Second.markdown"))
    ]);
    assert.deepEqual(await read(), []);
});
