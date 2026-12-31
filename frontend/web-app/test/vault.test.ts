import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDB } from "idb";
import { FileKind } from "sync-client/host";
import { SyncError } from "sync-client";
import { Vault, type Schema } from "../src/storage";
import { encoder } from "../src/files";
import { present, decoder } from "./vault-helpers";

test("destination lookups visit only conflicting paths across moves and restarts", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    const data = encoder.encode("text");

    await vault.createFolder("Notes/Empty");

    for (let i = 0; i < 100; i++) {
        const path = `Notes/${i}.md`;
        const { files, folders } = await vault.listPortablePaths(path);

        assert.deepEqual([...files], []);
        assert.deepEqual([...folders], []);

        await vault.writeIfUnchanged(path, undefined, { content: data });
    }

    await vault.moveFolder("Notes", "NOTES");
    await vault.deleteIfUnchanged("NOTES/0.md", data);

    const freed = await vault.listPortablePaths("NOTES/0.md");
    assert.deepEqual([...freed.files], []);
    assert.deepEqual([...freed.folders], []);

    await vault.close();

    const reopened = await Vault.open(name);
    t.after(async () => reopened.close());

    const missing = await reopened.listPortablePaths("NOTES/0.md");
    const same = await reopened.listPortablePaths("NOTES/1.MD");
    const renamed = await reopened.listPortablePaths("notes/new.md");

    assert.deepEqual([...missing.files], []);
    assert.deepEqual([...same.files], ["NOTES/1.md"]);
    assert.equal([...renamed.files].length, 99);
    assert.deepEqual(
        new Set(renamed.folders),
        new Set(["NOTES", "NOTES/Empty"])
    );

    await assert.rejects(
        reopened.writeIfUnchanged("notes/new.md", undefined, { content: data }),
        SyncError.isLocalChange
    );
});

test("binary files, fingerprints and sync metadata survive reopening", async () => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    const bytes = Uint8Array.of(0, 255, 128, 1);

    const file = await vault.create("Photos/image.png", bytes);

    await vault.persistence.save({
        settings: { vaultName: "test" }
    });
    await vault.star(file.path);
    await vault.rename(file.path, "Media/photo.png", file.id);

    const reopened = await Vault.open(name);

    assert.deepEqual(await reopened.read("Media/photo.png"), {
        content: bytes
    });
    assert.deepEqual(await reopened.persistence.load(), {
        settings: { vaultName: "test" }
    });
    assert.equal((await reopened.stat("Media"))?.kind, FileKind.Directory);
    assert.equal(await reopened.stat("Photos"), undefined);
    assert.equal((await reopened.snapshot(file.id))?.entry.starred, true);

    const listing = await reopened.listFilesRecursively();

    assert.deepEqual(listing.files, [
        {
            path: "Media/photo.png",
            stat: await reopened.stat("Media/photo.png")
        }
    ]);
    assert.deepEqual(
        await reopened.listFilesRecursively({ skip: () => true }),
        {
            files: [],
            blocked: []
        }
    );
    assert.equal(await reopened.removeEmptyDirectory("Media"), false);

    await reopened.deleteIfUnchanged("Media/photo.png", bytes);

    await assert.rejects(
        reopened.deleteIfUnchanged("Media/photo.png", bytes),
        SyncError.isLocalChange
    );

    assert.equal(await reopened.snapshot(file.id), undefined);
});

test("snapshot MIME follows renames and ignores the original blob type", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const bytes = Uint8Array.of(0, 255, 1);
    const file = await vault.create(
        "image.png",
        new Blob([bytes], { type: "text/html" })
    );
    const first = present(await vault.snapshot(file.id));

    await vault.rename(file.path, "renamed.jpg", file.id);
    const renamed = present(await vault.snapshot(file.id));

    assert.equal(first.blob.type, "image/png");
    assert.equal(renamed.blob.type, "image/jpeg");
    assert.deepEqual(new Uint8Array(await renamed.blob.arrayBuffer()), bytes);
});

test("closing a writer drains queued edits and rejects late writes", async () => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    const note = await vault.create("Note.md", encoder.encode("original"));

    const saved = vault.edit(note.id, note.revision, "committed");
    await vault.close();
    const entry = await saved;
    const next = await Vault.open(name);

    assert.equal((await next.snapshot(note.id))?.text, "committed");
    await assert.rejects(
        vault.edit(note.id, entry.revision, "late"),
        /another tab/u
    );
    await assert.rejects(vault.persistence.save({}));
    assert.equal((await next.snapshot(note.id))?.text, "committed");
});

test("a stale editor preserves the remote update and reports a recoverable conflict", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const file = await vault.create("Memo.md", encoder.encode("base"));
    const remote = vault.writeIfUnchanged(file.path, encoder.encode("base"), {
        content: encoder.encode("base remote")
    });
    const local = vault.edit(file.id, file.revision, "stale editor");

    await remote;

    await assert.rejects(local, /changed elsewhere/u);
    assert.equal(
        decoder.decode((await vault.read(file.path))?.content),
        "base remote"
    );
    assert.equal(vault.used, 11);
});

test("overwrite, alias and prefix collisions leave both files intact", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const one = await vault.create("Folder/Écho.md", Uint8Array.of(1));

    const two = await vault.create("B.md", Uint8Array.of(2));

    for (const path of [
        "FOLDER/other.md",
        "Folder/écho.md",
        "Folder",
        "B.md/child"
    ]) {
        await assert.rejects(
            vault.create(path, new Uint8Array()),
            /conflicts/u
        );
    }

    await assert.rejects(vault.rename(one.path, "B.md", one.id), /conflicts/u);
    await assert.rejects(
        vault.renameIfUnchanged(one.path, "B.md", { localId: one.id }),
        SyncError.isLocalChange
    );

    await assert.rejects(
        vault.create(one.path, new Uint8Array()),
        /already exists/u
    );
    assert.deepEqual((await vault.read("B.md"))?.content, Uint8Array.of(2));
    assert.deepEqual((await vault.read(one.path))?.content, Uint8Array.of(1));

    await vault.renameIfUnchanged("B.md", "b.md", { localId: two.id });
    assert.deepEqual((await vault.read("b.md"))?.content, Uint8Array.of(2));
});

test("imports, edits and sync writes succeed even when the estimate reports no space", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    const estimate = t.mock.fn(async () => ({ usage: 100, quota: 100 }));

    Object.defineProperty(navigator, "storage", {
        configurable: true,
        value: { estimate }
    });
    t.after(() => {
        Reflect.deleteProperty(navigator, "storage");
    });

    const note = await vault.create("Note.md", new Blob(["original"]));
    await vault.edit(note.id, note.revision, "original🌲");
    await vault.writeIfUnchanged("remote.pdf", undefined, {
        content: Uint8Array.of(1)
    });

    assert.equal((await vault.snapshot(note.id))?.text, "original🌲");
    assert.deepEqual(
        (await vault.read("remote.pdf"))?.content,
        Uint8Array.of(1)
    );
    assert.equal(estimate.mock.callCount(), 0);
});

test("a workspace with 5000 notes accepts large imports and sync writes", async () => {
    const name = crypto.randomUUID();
    await Vault.open(name);

    const db = await openDB<Schema>(name);
    const tx = db.transaction(["entries", "bytes"], "readwrite");
    const note = encoder.encode("sample note");

    for (let i = 0; i < 5000; i++) {
        const path = i + ".md";

        void tx.objectStore("entries").put({
            id: path,
            path,
            revision: "initial",
            size: note.length,
            modified: 0,
            starred: false
        });
        void tx.objectStore("bytes").put(note, path);
    }

    await tx.done;
    db.close();

    const vault = await Vault.open(name);
    assert.equal((await vault.snapshot("0.md"))?.text, "sample note");

    const chunk = new Blob([new Uint8Array(1024 * 1024)]);
    const large = new Blob(Array(129).fill(chunk));

    const attachment = await vault.create("archive.bin", large);
    assert.equal((await vault.snapshot(attachment.id))?.blob.size, large.size);

    const remote = new Uint8Array(11 * 1024 * 1024);
    await vault.writeIfUnchanged("remote.bin", undefined, { content: remote });

    assert.equal((await vault.stat("remote.bin"))?.size, remote.length);
});

test("large UTF-8 notes can be imported, edited and opened after syncing", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const text = "🌲".repeat(256 * 1024 + 1);

    const file = await vault.create("Forest.md", new Blob([text]));
    await vault.edit(file.id, file.revision, text + "a");

    assert.equal((await vault.snapshot(file.id))?.text, text + "a");

    await vault.writeIfUnchanged(file.path, encoder.encode(text + "a"), {
        content: encoder.encode(text + "b")
    });
    assert.equal((await vault.snapshot(file.id))?.text, text + "b");
});

test("an aborted file write preserves the saved revision and can be retried", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    const note = await vault.create("Note.md", encoder.encode("original"));
    const notify = t.mock.fn();

    vault.onChange = notify;

    // eslint-disable-next-line @typescript-eslint/unbound-method -- The mock invokes the original method with the intercepted object store.
    const { put } = IDBObjectStore.prototype;

    const failure = t.mock.method(
        IDBObjectStore.prototype,
        "put",
        function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
            const request = put.apply(this, args);

            if (this.name === "bytes") {
                request.addEventListener("success", () => {
                    this.transaction.abort();
                });
            }

            return request;
        }
    );

    await assert.rejects(vault.edit(note.id, note.revision, "draft"), {
        name: "AbortError"
    });

    failure.mock.restore();

    assert.equal(notify.mock.callCount(), 0);
    assert.deepEqual(vault.files, [note]);

    const reopened = await Vault.open(name);

    assert.deepEqual(reopened.files, [note]);
    assert.equal((await reopened.snapshot(note.id))?.text, "original");

    await vault.edit(note.id, note.revision, "draft");
    assert.equal((await vault.snapshot(note.id))?.text, "draft");
});

test("a remote plan cannot delete or replace a file edited since its scan", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const note = await vault.create("Note.md", encoder.encode("before"));
    const scanned = present(await vault.read(note.path)).content;

    await vault.edit(note.id, note.revision, "after");

    await assert.rejects(
        vault.deleteIfUnchanged(note.path, scanned),
        /Note.md/u
    );
    await assert.rejects(
        vault.writeIfUnchanged(note.path, scanned, {
            content: encoder.encode("older")
        }),
        /Note.md/u
    );
    assert.equal(
        decoder.decode((await vault.read(note.path))?.content),
        "after"
    );

    const rescanned = present(await vault.read(note.path)).content;

    await vault.renameIfUnchanged(note.path, "Renamed.md", {
        localId: note.id
    });
    await vault.writeIfUnchanged("Renamed.md", rescanned, {
        content: encoder.encode("updated")
    });

    assert.equal(
        decoder.decode((await vault.read("Renamed.md"))?.content),
        "updated"
    );
});

test("draft recovery uses a portable, available sibling even for a full-length filename", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const path = "Journal/" + "木".repeat(84) + ".md";

    const first = await vault.saveDraft(path, "first");

    await vault.rename(
        first.path,
        first.path.replace("(draft)", "(DRAFT)"),
        first.id
    );

    const second = await vault.saveDraft(path, "second");

    assert.match(second.path, /^Journal\/.* \(draft 2\)\.md$/u);
    assert.ok(encoder.encode(second.path.split("/")[1]).length <= 255);
    assert.equal((await vault.snapshot(second.id))?.text, "second");

    await vault.create("Journal/Taken", new Blob(["new file"]));

    const relocated = await vault.saveDraft(
        "Journal/Taken/Note.md",
        "recovered"
    );

    assert.equal(relocated.path, "Journal/Note (draft).md");
    assert.equal((await vault.snapshot(relocated.id))?.text, "recovered");
});

test("a plan cannot move a replacement file or an edited source using stale metadata", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const file = await vault.create("A.md", new Blob(["first"]));

    await vault.edit(file.id, file.revision, "second");

    await assert.rejects(
        vault.renameIfUnchanged(file.path, "B.md", {
            localId: file.id,
            fingerprint: file.revision
        })
    );

    await vault.deleteSelection([present(vault.entry(file.id))]);
    await vault.create(file.path, new Blob(["first"]));

    await assert.rejects(
        vault.renameIfUnchanged(file.path, "B.md", { localId: file.id })
    );
});

test("server addresses require TLS outside loopback, including when the app runs locally", async () => {
    const { serverURL } = await import("../src/endpoint");

    assert.equal(serverURL("http://127.0.0.2:3000/"), "http://127.0.0.2:3000");
    assert.equal(
        serverURL("https://vault.example/api"),
        "https://vault.example/api"
    );

    for (const url of [
        "http://vault.example",
        "http://127.0.0.1.example",
        "https://u:p@vault.example",
        "https://vault.example/?token=x"
    ]) {
        assert.throws(() => serverURL(url));
    }
});
