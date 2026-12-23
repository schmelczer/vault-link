import assert from "node:assert/strict";
import { test } from "node:test";
import {
    planSyncedPath,
    suggestPath,
    validatePath
} from "../../src/file-operations/local-paths";

test("local paths must be portable, normalized and outside client metadata", () => {
    for (const path of [
        "",
        "../note",
        "A//B",
        "con.txt",
        ".vault-link-sync/x",
        ".vaultlink/secret",
        ".obsidian/plugins/vault-link/data.json",
        "notes/.vaultlink-write-12345678-1234-1234-1234-123456789abc.tmp",
        "cafe\u0301.md",
        "\ud800",
        "x.".repeat(130),
        "é".repeat(128),
        "A?.jpg"
    ]) {
        assert.throws(() => {
            validatePath(path);
        }, /reserved|portable/u);
    }

    validatePath("Notes/" + "木".repeat(84) + ".md");
});

test("local validation distinguishes shared parents from alias and prefix collisions", () => {
    const files = ["Journal/Écho.md"];
    const folders = ["Journal/Empty"];

    validatePath("Journal/Empty/Note.md", files, folders);

    for (const path of ["Journal", "journal/B.md", "Journal/écho.md/Child"]) {
        assert.throws(() => {
            validatePath(path, files, folders);
        }, /conflicts with “Journal\/Écho”/u);
    }

    assert.throws(() => {
        validatePath("Journal/EMPTY", files, folders);
    }, /conflicts with folder “Journal\/Empty”/u);
});

test("a folder can change case but cannot move into an alias of itself", () => {
    const files = ["Straße/Note.md", "Other.md"];
    const folders = ["Straße", "Straße/Empty"];

    validatePath("STRASSE", files, folders, "Straße");

    assert.throws(() => {
        validatePath("STRASSE/Sub", files, folders, "Straße");
    }, /inside itself/u);
    assert.throws(() => {
        validatePath("Other.md", files, folders, "Straße");
    }, /conflicts/u);
});

test("suggestions skip files, implicit directories and explicit empty folders", () => {
    const files = ["Notes/Untitled 2.MD", "Notes/Untitled 3.md/Photo.jpg"];
    const folders = ["Notes", "Notes/UNTITLED.md"];

    const path = suggestPath(
        "Notes/Untitled.md",
        files.values(),
        folders.values()
    );

    assert.equal(path, "Notes/Untitled 4.md");
    validatePath(path, files, folders);
});

test("copy numbering preserves the extension and fits the UTF-8 limit", () => {
    const source = "木".repeat(84) + ".md";
    const first = suggestPath(source, [source], [], " copy");

    const second = suggestPath(source, [source, first], [], " copy");

    assert.equal(first, "木".repeat(82) + " copy.md");
    assert.equal(second, "木".repeat(81) + " copy 2.md");
    validatePath(second, [source, first]);
});

test("suffixes cannot create subfolders or retry an occupied name forever", () => {
    const files = ["Note copy.md"];

    assert.throws(() => {
        suggestPath("Note.md", files, [], "/Other");
    }, /slash/u);
    assert.throws(() => {
        suggestPath("Note.md", files, [], () => " copy");
    }, /distinct filename/u);
});

test("suggestions fall back to the nearest usable parent and retry there", () => {
    const files = ["Journal/Note (draft).md"];
    const folders = ["Journal/OLD"];

    const path = suggestPath("Journal/Old/Sub/Note.md", files, folders, (n) =>
        n === 1 ? " (draft)" : ` (draft ${n})`
    );

    assert.equal(path, "Journal/Note (draft 2).md");
    validatePath(path, files, folders);
});

test("incoming files align empty folders only when no file or folder blocks the write", () => {
    const folders = ["Notes", "Notes/Empty"];
    const path = "notes/Note.md";

    const plan = planSyncedPath(path, [], folders);
    const file = planSyncedPath(path, ["Notes/Other.md"], folders);
    const folder = planSyncedPath("notes/Empty", [], folders);

    assert.deepEqual(plan, { add: ["notes", "notes/Empty"], remove: folders });
    assert.deepEqual(file, {
        collision: "Notes/Other.md",
        add: [],
        remove: []
    });
    assert.deepEqual(folder, { collision: "notes/Empty", add: [], remove: [] });
});
