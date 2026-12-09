import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDB } from "idb";
import { FileKind } from "sync-client";
import { Vault } from "../src/storage";
import { decoder, encoder, validatePath } from "../src/files";
import { attachmentLink, linkedPaths } from "../src/links";

test("binary files, fingerprints and sync metadata survive reopening", async () => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    const bytes = Uint8Array.of(0, 255, 128, 1);
    const file = await vault.create("Photos/image.png", bytes);
    await vault.persistence.save({
        settings: { vaultName: "test", maxFileSizeMB: 10 }
    });
    await vault.star(file.path);
    await vault.rename(file.path, "Media/photo.png", "local");
    const reopened = await Vault.open(name);
    assert.deepEqual(await reopened.read("Media/photo.png"), {
        content: bytes
    });
    assert.deepEqual(await reopened.persistence.load(), {
        settings: { vaultName: "test", maxFileSizeMB: Infinity }
    });
    assert.equal((await reopened.stat("Media"))?.kind, FileKind.Directory);
    assert.equal(await reopened.stat("Photos"), undefined);
    assert.equal((await reopened.snapshot(file.id))?.entry.starred, true);
    assert.deepEqual(await reopened.listFilesRecursively("Media"), ["Media/photo.png"]);
    assert.deepEqual(await reopened.listFilesRecursively("", () => true), []);
    assert.equal(await reopened.removeEmptyDirectory("Media"), false);
    await reopened.deleteFile("Media/photo.png");
    await reopened.deleteFile("Media/photo.png");
    assert.equal(await reopened.snapshot(file.id), undefined);
});

test("a stale editor preserves the remote update and reports a recoverable conflict", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const file = await vault.create("Memo.md", encoder.encode("base"));
    const remote = vault.atomicUpdateText(file.path, (current) => ({
        text: current.text + " remote",
        cursors: []
    }));
    const local = vault.edit(file.id, file.revision, "stale editor");
    await remote;
    await assert.rejects(local, /changed elsewhere/u);
    assert.equal(decoder.decode((await vault.read(file.path))?.content), "base remote");
    assert.equal(vault.used, 11);
});

test("overwrite, alias and prefix collisions leave both files intact", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const one = await vault.create("Folder/Écho.md", Uint8Array.of(1));
    await vault.create("B.md", Uint8Array.of(2));
    for (const path of ["FOLDER/other.md", "Folder/écho.md", "Folder", "B.md/child"]) {
        await assert.rejects(vault.create(path, new Uint8Array()), /conflicts/u);
    }
    await assert.rejects(vault.rename(one.path, "B.md"), /conflicts/u);
    await assert.rejects(vault.create(one.path, new Uint8Array()), /already exists/u);
    assert.deepEqual((await vault.read("B.md"))?.content, Uint8Array.of(2));
    assert.deepEqual((await vault.read(one.path))?.content, Uint8Array.of(1));
    await vault.rename("B.md", "b.md");
    assert.deepEqual((await vault.read("b.md"))?.content, Uint8Array.of(2));
});

test("portable names and Markdown attachments preserve nested paths and encoded filenames", () => {
    for (const path of [
        "",
        "../note",
        "A//B",
        "con.txt",
        ".vault-link-sync/x",
        ".vaultlink/secret",
        "x.".repeat(130),
        "é".repeat(128),
        "A?.jpg"
    ]) {
        assert.throws(() => validatePath(path, []), Error);
    }
    const file = "Attachments/Field [spring] (1).png";
    const link = attachmentLink("Journal/2026/Trip.md", file);
    assert.deepEqual([...linkedPaths(link, "Journal/2026/Trip.md")], [file]);
    assert.deepEqual([...linkedPaths("[link](https://example.com)", "Note.md")], []);
});

test("quota checks reject growth atomically, while shrinking and deleting can free space", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    const note = await vault.create("Note.md", encoder.encode("original"));
    let usage = 97;
    Object.defineProperty(navigator, "storage", {
        configurable: true,
        value: { estimate: async () => ({ usage, quota: 100 }) }
    });
    t.after(() => {
        Reflect.deleteProperty(navigator, "storage");
    });
    await assert.rejects(vault.edit(note.id, note.revision, "original🌲"), /browser storage/u);
    assert.deepEqual(await vault.read(note.path), {
        content: encoder.encode("original")
    });
    const updated = await vault.edit(note.id, note.revision, "original€");
    usage = 100;
    await assert.rejects(vault.create("photo.jpg", new Blob(["x"])), /browser storage/u);
    await assert.rejects(
        vault.write("remote.pdf", { content: Uint8Array.of(1) }),
        /browser storage/u
    );
    assert.equal(await vault.stat("photo.jpg"), undefined);
    assert.equal(await vault.stat("remote.pdf"), undefined);
    await vault.edit(note.id, updated.revision, "less");
    await vault.deleteFile(note.path);
    assert.equal(vault.used, 0);
});

test("a workspace beyond the former file count and byte caps accepts imports and sync writes", async () => {
    const name = crypto.randomUUID();
    await Vault.open(name);
    const db = await openDB(name, 1);
    const tx = db.transaction(["entries", "bytes"], "readwrite");
    const legacy = encoder.encode("old note");
    for (let i = 0; i < 5000; i++) {
        const path = i + ".md";
        void tx.objectStore("entries").put({
            id: path,
            path,
            revision: "old",
            size: legacy.length,
            modified: 0,
            starred: false
        });
        void tx.objectStore("bytes").put(legacy, path);
    }
    await tx.done;
    db.close();

    const vault = await Vault.open(name);
    assert.equal((await vault.snapshot("0.md"))?.text, "old note");
    const chunk = new Blob([new Uint8Array(1024 * 1024)]);
    const large = new Blob(Array(129).fill(chunk));
    const attachment = await vault.create("archive.bin", large);
    assert.equal((await vault.snapshot(attachment.id))?.blob.size, large.size);
    const remote = new Uint8Array(11 * 1024 * 1024);
    await vault.write("remote.bin", { content: remote });
    assert.equal((await vault.stat("remote.bin"))?.size, remote.length);
});

test("large UTF-8 notes can be imported, edited and opened after syncing", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const text = "🌲".repeat(256 * 1024 + 1);
    const file = await vault.create("Forest.md", new Blob([text]));
    await vault.edit(file.id, file.revision, text + "a");
    assert.equal((await vault.snapshot(file.id))?.text, text + "a");
    await vault.write(file.path, { content: encoder.encode(text + "b") });
    assert.equal((await vault.snapshot(file.id))?.text, text + "b");
});

test("writes fall back to IndexedDB when a browser cannot estimate space", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    const storage = {
        estimate: async (): Promise<StorageEstimate> => ({ usage: 20 })
    };
    Object.defineProperty(navigator, "storage", {
        configurable: true,
        value: storage
    });
    t.after(() => {
        Reflect.deleteProperty(navigator, "storage");
    });
    const file = await vault.create("draft.md", encoder.encode("one"));
    storage.estimate = async () => {
        throw new Error("Unavailable");
    };
    await vault.edit(file.id, file.revision, "one two");
    assert.equal((await vault.snapshot(file.id))?.text, "one two");
});

test("a remote plan cannot delete or replace a file edited since its scan", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const note = await vault.create("Note.md", encoder.encode("before"));
    await vault.listFilesRecursively();
    await vault.edit(note.id, note.revision, "after");
    await assert.rejects(vault.deleteFile(note.path), /Note.md/u);
    await assert.rejects(vault.write(note.path, { content: encoder.encode("older") }), /Note.md/u);
    assert.equal(decoder.decode((await vault.read(note.path))?.content), "after");
    await vault.listFilesRecursively();
    await vault.rename(note.path, "Renamed.md");
    await vault.write("Renamed.md", { content: encoder.encode("updated") });
    assert.equal(decoder.decode((await vault.read("Renamed.md"))?.content), "updated");
});
