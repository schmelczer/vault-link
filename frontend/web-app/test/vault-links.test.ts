import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Vault } from "../src/storage";
import { encoder } from "../src/files";
import { attachmentLink, linkedPaths } from "../src/links";
import { WikiIndex } from "../src/wiki-index";
import { present } from "./vault-helpers";

test("Markdown attachments preserve nested paths and encoded filenames", () => {
    const file = "Attachments/Field [spring] (1).png";
    const link = attachmentLink("Journal/2026/Trip.md", file);

    assert.deepEqual([...linkedPaths(link, "Journal/2026/Trip.md")], [file]);
    assert.deepEqual(
        [...linkedPaths("[link](https://example.com)", "Note.md")],
        []
    );
});

test("a request that throws during a linked file move rolls back the whole transaction", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);

    await vault.create("image.png", new Blob(["image"]));

    const note = await vault.create(
        "Note.md",
        new Blob(["![picture](image.png)"])
    );

    // eslint-disable-next-line @typescript-eslint/unbound-method -- The mock invokes the original method with the intercepted object store.
    const { put } = IDBObjectStore.prototype;

    t.mock.method(
        IDBObjectStore.prototype,
        "put",
        function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
            if (this.name === "bytes") {
                throw new DOMException("Full", "QuotaExceededError");
            }

            return put.apply(this, args);
        }
    );

    await assert.rejects(
        vault.rename(
            "image.png",
            "new.png",
            present(vault.entryAtPath("image.png")).id
        ),
        {
            name: "QuotaExceededError"
        }
    );

    const reopened = await Vault.open(name);

    assert.ok(await reopened.stat("image.png"));
    assert.equal(await reopened.stat("new.png"), undefined);
    assert.deepEqual((await reopened.snapshot(note.id))?.entry, note);
    assert.equal(
        (await reopened.snapshot(note.id))?.text,
        "![picture](image.png)"
    );
});

test("linked files include only referenced definitions and use the first matching label", () => {
    const note = [
        "![see][FULL   label] [collapsed][] [short] `[unused]`",
        "",
        "[full label]: images/one.png",
        "[full label]: duplicate.png",
        "[collapsed]: two.png",
        "[short]: three.pdf",
        "[unused]: hidden.png"
    ].join("\n");

    assert.deepEqual(
        [...linkedPaths(note, "Note.md")],
        ["images/one.png", "two.png", "three.pdf"]
    );
});

test("local moves preserve inline links, titles, fragments and reference definitions in one commit", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const note = await vault.create(
        "Journal/Trip.md",
        new Blob([
            '[photo](../image.png#page "detail")\n\n[download]: ../image.png\n\n`[example](../image.png)`'
        ])
    );

    await vault.create("image.png", new Blob(["image"]));
    await vault.rename(
        "image.png",
        "Media/image 1.png",
        present(vault.entryAtPath("image.png")).id
    );
    await vault.rename(note.path, "Deep/Journal/Trip.md", note.id);

    const text = (await vault.snapshot(note.id))?.text;

    assert.equal(
        text,
        '[photo](<../../Media/image%201.png#page> "detail")\n\n[download]: <../../Media/image%201.png>\n\n`[example](../image.png)`'
    );
    assert.deepEqual(
        [...linkedPaths(text, "Deep/Journal/Trip.md")],
        ["Media/image 1.png"]
    );
});

test("moves normalize decomposed link targets and leave plain text untouched", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const links = "[literal](Cafe\u0301.pdf) [encoded](Cafe%CC%81.pdf#page)";

    const note = await vault.create("N.md", new Blob([links]));
    const plain = await vault.create("Example.txt", new Blob([links]));
    const pdf = await vault.create("Café.pdf", new Blob());

    assert.deepEqual([...linkedPaths(links, note.path)], [pdf.path]);

    await vault.rename(pdf.path, "Archive/Book.pdf", pdf.id);
    await vault.rename(plain.path, "Archive/Example.txt", plain.id);

    assert.equal(
        (await vault.snapshot(note.id))?.text,
        "[literal](<Archive/Book.pdf>) [encoded](<Archive/Book.pdf#page>)"
    );
    assert.equal((await vault.snapshot(plain.id))?.text, links);
    assert.equal(vault.entry(plain.id)?.revision, plain.revision);
});

test("backlinks and moves share references but only moves rewrite unused definitions", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    const target = await vault.create("x.bin", new Blob());
    const unused = await vault.create(
        "Unused.md",
        new Blob(["[unused]: x.bin"])
    );
    const linked = await vault.create("Linked.md", new Blob(["[link](x.bin)"]));
    await vault.create("Other.md", new Blob(["Unrelated"]));

    const backlinks = async (): Promise<string[]> => {
        const wiki = new WikiIndex(vault.files.map((file) => file.path));
        const files = await vault.backlinks(
            present(vault.entry(target.id)),
            vault.files,
            wiki,
            new AbortController().signal
        );

        return files.map((file) => file.path);
    };

    assert.deepEqual(await backlinks(), [linked.path]);

    const reads = t.mock.method(IDBObjectStore.prototype, "get");

    await vault.rename(target.path, "y.bin", target.id);

    assert.equal(reads.mock.callCount(), 2);
    assert.deepEqual(
        new Set(reads.mock.calls.map((call) => call.arguments[0])),
        new Set([unused.id, linked.id])
    );
    assert.equal((await vault.snapshot(unused.id))?.text, "[unused]: <y.bin>");
    assert.deepEqual(await backlinks(), [linked.path]);

    await vault.writeIfUnchanged(
        linked.path,
        present(await vault.read(linked.path)).content,
        { content: encoder.encode("No link") }
    );
    assert.deepEqual(await backlinks(), []);

    await vault.deleteSelection([present(vault.entry(unused.id))]);
    await vault.create(unused.path, new Blob(["[[y.bin]]"]));

    assert.deepEqual(await backlinks(), [unused.path]);
});

test("a warm link index skips unrelated notes and invalidates replaced and moved sources", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    const first = await vault.create("A.md", new Blob(["unrelated"]));
    const second = await vault.create("B.md", new Blob(["unrelated"]));

    await vault.create("x.bin", new Blob());
    await vault.rename(
        "x.bin",
        "y.bin",
        present(vault.entryAtPath("x.bin")).id
    );

    // eslint-disable-next-line @typescript-eslint/unbound-method -- The mock invokes the original with the intercepted object store.
    const { get } = IDBObjectStore.prototype;
    const reads: IDBValidKey[] = [];

    t.mock.method(
        IDBObjectStore.prototype,
        "get",
        function (this: IDBObjectStore, key: IDBValidKey) {
            if (this.name === "bytes") {
                reads.push(key);
            }

            return get.call(this, key);
        }
    );

    await vault.rename(
        "y.bin",
        "z.bin",
        present(vault.entryAtPath("y.bin")).id
    );
    assert.equal(reads.length, 0);

    await vault.writeIfUnchanged(first.path, encoder.encode("unrelated"), {
        content: encoder.encode("[file](z.bin)")
    });
    reads.length = 0;

    await vault.rename(
        "z.bin",
        "new.bin",
        present(vault.entryAtPath("z.bin")).id
    );

    assert.deepEqual(reads, [first.id]);

    await vault.rename(first.path, "Docs/A.md", first.id);
    await vault.rename(
        "new.bin",
        "last.bin",
        present(vault.entryAtPath("new.bin")).id
    );

    assert.equal(
        (await vault.snapshot(first.id))?.text,
        "[file](<../last.bin>)"
    );
    assert.ok(!reads.includes(second.id));
});

test("wiki links follow local moves, preserve aliases and ignore literal examples", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const note = await vault.create(
        "Journal/Trip.md",
        new Blob([
            "[[Log]] [[Journal/Log.md#Day|first day]] [[Photo.jpg]] ![[Photo.jpg]]\n\n" +
                "`[[Log]]` \\[[Log]]\n\n```js\n[[Log]]\n```"
        ])
    );

    await vault.create("Journal/Log.md", new Blob());
    await vault.create("Images/Photo.jpg", new Blob());
    await vault.rename(
        "Journal/Log.md",
        "Archive/Old Log.md",
        present(vault.entryAtPath("Journal/Log.md")).id
    );
    await vault.rename(
        "Images/Photo.jpg",
        "Images/Camp.jpg",
        present(vault.entryAtPath("Images/Photo.jpg")).id
    );

    assert.equal(
        (await vault.snapshot(note.id))?.text,
        "[[Old Log]] [[Archive/Old Log.md#Day|first day]] [[Camp.jpg]] ![[Camp.jpg]]\n\n" +
            "`[[Log]]` \\[[Log]]\n\n```js\n[[Log]]\n```"
    );
});

for (const target of ["My #1.md", "Plan [2].md", " Leading.md"]) {
    test(`renaming to ${target} keeps aliases, headings, embeds and undo`, async (t) => {
        const vault = await Vault.open(crypto.randomUUID());
        t.after(async () => vault.close());

        const original = "[[Old#First day|Alias]] ![[Old]]";
        const note = await vault.create("Note.md", new Blob([original]));
        await vault.create("Old.md", new Blob());
        const actions: (() => Promise<void>)[] = [];
        vault.onUndo = (action): void => {
            actions.push(action.run);
        };

        await vault.rename(
            "Old.md",
            target,
            present(vault.entryAtPath("Old.md")).id
        );

        const text = present((await vault.snapshot(note.id))?.text);
        const href = encodeURIComponent(target);
        assert.equal(text, `[Alias](<${href}#First%20day>) ![Old](<${href}>)`);
        assert.deepEqual([...linkedPaths(text, note.path)], [target]);

        await present(actions[0])();

        assert.equal((await vault.snapshot(note.id))?.text, original);
    });
}

test("moving a wiki link into a folder with a duplicate title keeps the original destination", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const note = await vault.create("A/Note.md", new Blob(["[[Project]]"]));

    await vault.create("A/Project.md", new Blob());
    await vault.create("B/Project.md", new Blob());
    await vault.rename(note.path, "B/Note.md", note.id);

    assert.equal((await vault.snapshot(note.id))?.text, "[[A/Project]]");
});

test("wiki suggestions disambiguate titles and filter embeds to images", () => {
    const source = "A/Source.md";
    const wiki = new WikiIndex([source, "A/Plan.md", "B/Plan.md", "Photo.png"]);
    const choices = wiki.suggestions(source, false);

    assert.deepEqual(
        choices.map((option) => option.href),
        ["Plan", "B/Plan", "Photo.png"]
    );
    assert.deepEqual(
        choices.map((option) => option.detail),
        ["A", "B", "Files"]
    );
    assert.deepEqual(wiki.suggestions(source, true), choices.slice(-1));
});
