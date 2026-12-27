import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDB } from "idb";
import { FileKind, LocalChangesDuringReconciliation } from "sync-client";
import { Vault, type Schema } from "../src/storage";
import {
    encoder,
    pathForSegment,
    pathForTitle,
    titleOf,
    withoutExtension
} from "../src/files";
import { attachmentLink, linkedPaths } from "../src/links";
import { WikiIndex } from "../src/wiki-index";
import { resolveDestination } from "../../sync-client/src/file-operations/file-paths";

const decoder = new TextDecoder();

function present<T>(value: T | undefined): T {
    assert.ok(value !== undefined, "Expected the entry to exist");
    return value;
}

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
    await vault.deleteFile("NOTES/0.md");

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
        LocalChangesDuringReconciliation
    );
});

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

    const listing = await reopened.listFilesRecursively({ root: "Media" });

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

    await reopened.deleteFile("Media/photo.png");
    await reopened.deleteFile("Media/photo.png");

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

    await vault.rename(file.path, "renamed.jpg", "local");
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

    await vault.create("B.md", Uint8Array.of(2));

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

    await assert.rejects(vault.rename(one.path, "B.md", "local"), /conflicts/u);
    await assert.rejects(
        vault.renameIfUnchanged(one.path, "B.md", { localId: one.id }),
        LocalChangesDuringReconciliation
    );

    await assert.rejects(
        vault.create(one.path, new Uint8Array()),
        /already exists/u
    );
    assert.deepEqual((await vault.read("B.md"))?.content, Uint8Array.of(2));
    assert.deepEqual((await vault.read(one.path))?.content, Uint8Array.of(1));

    await vault.rename("B.md", "b.md");
    assert.deepEqual((await vault.read("b.md"))?.content, Uint8Array.of(2));
});

test("the rename dialog accepts a path and preserves the original extension", () => {
    const path = "Trips.2026/receipt.v1.JPEG";

    assert.equal(titleOf(path), "receipt.v1");
    assert.equal(withoutExtension(path), "Trips.2026/receipt.v1");
    assert.equal(
        pathForTitle(path, "Archive/receipt.v2"),
        "Archive/receipt.v2.JPEG"
    );
    assert.throws(() => pathForTitle(path, "Archive/"), /filename/u);
    assert.equal(titleOf(".env"), ".env");
    assert.equal(pathForTitle(".env", "Config/.local"), "Config/.local");
    assert.equal(pathForTitle("LICENSE", "Docs.v2/License"), "Docs.v2/License");
    assert.throws(
        () => pathForTitle("LICENSE", "License.txt"),
        /no extension/u
    );
});

test("inline edits change only the chosen folder or the filename without its extension", () => {
    const path = "Trips.2026/Trips.2026/receipt.v1.JPEG";

    assert.equal(
        pathForSegment(path, "receipt.v2"),
        "Trips.2026/Trips.2026/receipt.v2.JPEG"
    );
    assert.equal(
        pathForSegment(path, "Archive", "Trips.2026"),
        "Archive/Trips.2026/receipt.v1.JPEG"
    );
    assert.equal(
        pathForSegment(path, " Cafe\u0301 ", "Trips.2026/Trips.2026"),
        "Trips.2026/Café/receipt.v1.JPEG"
    );
    assert.equal(pathForSegment("Docs/.env", ".local"), "Docs/.local");
    assert.throws(
        () => pathForSegment("Docs/LICENSE", "License.txt"),
        /no extension/u
    );

    for (const draft of ["", "  ", "Archive/new", "Archive\\new"]) {
        assert.throws(() => pathForSegment(path, draft));
        assert.throws(() => pathForSegment(path, draft, "Trips.2026"));
    }
});

test("reserved and nonportable paths are rejected before a local write", async () => {
    const vault = await Vault.open(crypto.randomUUID());

    await assert.rejects(
        vault.create(".vaultlink/secret", new Blob()),
        /reserved/u
    );
    await assert.rejects(vault.create("con.txt", new Blob()), /portable/u);

    assert.deepEqual(vault.files, []);
});

test("Markdown attachments preserve nested paths and encoded filenames", () => {
    const file = "Attachments/Field [spring] (1).png";
    const link = attachmentLink("Journal/2026/Trip.md", file);

    assert.deepEqual([...linkedPaths(link, "Journal/2026/Trip.md")], [file]);
    assert.deepEqual(
        [...linkedPaths("[link](https://example.com)", "Note.md")],
        []
    );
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
    await vault.write("remote.pdf", { content: Uint8Array.of(1) });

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

    await vault.rename(note.path, "Renamed.md");
    await vault.writeIfUnchanged("Renamed.md", rescanned, {
        content: encoder.encode("updated")
    });

    assert.equal(
        decoder.decode((await vault.read("Renamed.md"))?.content),
        "updated"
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

    await assert.rejects(vault.rename("image.png", "new.png", "local"), {
        name: "QuotaExceededError"
    });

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
    await vault.rename("image.png", "Media/image 1.png", "local");
    await vault.rename(note.path, "Deep/Journal/Trip.md", "local");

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

test("draft recovery uses a portable, available sibling even for a full-length filename", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const path = "Journal/" + "木".repeat(84) + ".md";

    const first = await vault.saveDraft(path, "first");

    await vault.rename(
        first.path,
        first.path.replace("(draft)", "(DRAFT)"),
        "local"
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

    await vault.deleteFile(file.path, "local");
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

test("empty folders persist alongside folders inferred from files", async () => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    const entry = await vault.create(
        "Trips/Alps/Photo.jpg",
        Uint8Array.of(0, 255)
    );

    assert.deepEqual(vault.folders, ["Trips", "Trips/Alps"]);

    await vault.createFolder("Trips/Plans/Ideas");
    const reopened = await Vault.open(name);
    const { files } = await reopened.listFilesRecursively();

    assert.deepEqual(reopened.entry(entry.id), entry);
    assert.deepEqual(reopened.folders, [
        "Trips",
        "Trips/Alps",
        "Trips/Plans",
        "Trips/Plans/Ideas"
    ]);
    assert.deepEqual(
        files.map((file) => file.path),
        [entry.path]
    );
    assert.equal(
        await reopened.removeEmptyDirectory("Trips/Plans/Ideas"),
        false
    );

    for (const [wanted, expected] of [
        ["Trips/Plans/new.pdf", "Trips/Plans/new.pdf"],
        ["Trips/PLANS/new.pdf", "Trips/PLANS/new.pdf"],
        ["trips/other", "trips (conflict remote)/other"],
        ["Trips/PLANS/Ideas", "Trips/PLANS/Ideas (conflict remote)"]
    ] as const) {
        const { path } = await resolveDestination(
            reopened,
            {},
            "remote",
            wanted
        );

        assert.equal(path, expected);
    }

    for (const path of ["Trips/Plans", "trips/other", "Trips/PLANS/note.md"]) {
        await assert.rejects(reopened.create(path, new Blob()), /conflicts/);
    }

    await reopened.deleteFolder("Trips/Plans/Ideas");

    assert.equal(
        (await reopened.stat("Trips/Plans"))?.kind,
        FileKind.Directory
    );
    assert.equal(await reopened.stat("Trips/Plans/Ideas"), undefined);
});

test("moving a folder preserves mixed files, local identities, empty subfolders and relative links", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    const note = await vault.create(
        "Trip/Log.md",
        new Blob([
            "[photo](Media/pic.png) [again](../Trip/Media/pic.png) [home](../Home.md#top)"
        ])
    );

    const photo = await vault.create(
        "Trip/Media/pic.png",
        Uint8Array.of(0, 255)
    );

    await vault.star(photo.path);

    const home = await vault.create(
        "Home.md",
        new Blob(["[log](Trip/Log.md) ![img](Trip/Media/pic.png)"])
    );

    await vault.createFolder("Trip/Empty");
    await vault.create("Tripod/keep.txt", new Blob(["keep"]));

    const changed = t.mock.fn<NonNullable<Vault["onChange"]>>();
    vault.onChange = changed;

    for (const destination of [
        "Trip/Child",
        "tRIP/Child",
        "Tripod",
        "Home.md/Trip",
        "../Bad",
        ""
    ]) {
        await assert.rejects(vault.moveFolder("Trip", destination));
    }

    assert.equal(changed.mock.callCount(), 0);

    await vault.moveFolder("Trip", "Archive/Trip");

    assert.deepEqual(
        present(changed.mock.calls[0])
            .arguments[0].map((c: { path: string }) => c.path)
            .sort(),
        ["Archive/Trip/Log.md", "Archive/Trip/Media/pic.png", "Home.md"]
    );

    const reopened = await Vault.open(name);

    assert.equal(
        (await reopened.snapshot(note.id))?.text,
        "[photo](Media/pic.png) [again](../Trip/Media/pic.png) [home](<../../Home.md#top>)"
    );
    assert.equal(
        (await reopened.snapshot(home.id))?.text,
        "[log](<Archive/Trip/Log.md>) ![img](<Archive/Trip/Media/pic.png>)"
    );
    assert.deepEqual(reopened.entry(photo.id), {
        ...photo,
        path: "Archive/Trip/Media/pic.png",
        starred: true
    });
    assert.deepEqual(
        (await reopened.read("Archive/Trip/Media/pic.png"))?.content,
        Uint8Array.of(0, 255)
    );
    assert.equal(await reopened.stat("Trip"), undefined);
    assert.ok(await reopened.stat("Archive/Trip/Empty"));

    await reopened.moveFolder("Archive/Trip", "Archive/TRIP");

    assert.equal(
        (await reopened.snapshot(note.id))?.text,
        "[photo](Media/pic.png) [again](<Media/pic.png>) [home](<../../Home.md#top>)"
    );

    await reopened.deleteFolder("Archive/TRIP");
    const after = await Vault.open(name);
    const { files } = await after.listFilesRecursively();

    assert.deepEqual(after.folders, ["Archive", "Tripod"]);
    assert.deepEqual(files.map((file) => file.path).sort(), [
        "Home.md",
        "Tripod/keep.txt"
    ]);
    assert.equal(await after.snapshot(photo.id), undefined);
    assert.equal(
        after.used,
        after.files.reduce((total, f) => total + f.size, 0)
    );
});

test("a failed folder move rolls back every file, link and folder before notifying sync", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);

    await vault.createFolder("Old/Empty");
    await vault.create("Old/file.bin", Uint8Array.of(255));

    const note = await vault.create(
        "Index.md",
        new Blob(["[link](Old/file.bin)"])
    );

    // eslint-disable-next-line @typescript-eslint/unbound-method -- The mock invokes the original method with the intercepted object store.
    const { put } = IDBObjectStore.prototype;
    const failure = t.mock.method(
        IDBObjectStore.prototype,
        "put",
        function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
            if (this.name === "bytes") {
                throw new DOMException("Full", "QuotaExceededError");
            }

            return put.apply(this, args);
        }
    );
    const changed = t.mock.fn<NonNullable<Vault["onChange"]>>();

    vault.onChange = changed;

    await assert.rejects(vault.moveFolder("Old", "New"), {
        name: "QuotaExceededError"
    });

    failure.mock.restore();
    assert.equal(changed.mock.callCount(), 0);

    for (const copy of [vault, await Vault.open(name)]) {
        assert.deepEqual(copy.folders, ["Old", "Old/Empty"]);
        assert.deepEqual(await copy.read("Old/file.bin"), {
            content: Uint8Array.of(255)
        });
        assert.equal(
            (await copy.snapshot(note.id))?.text,
            "[link](Old/file.bin)"
        );
    }

    await vault.moveFolder("Old", "New");
    assert.equal(changed.mock.callCount(), 1);
});

test("delete checks the confirmed file identity, revision, and folder contents inside the queue", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const note = await vault.create("Old/A.md", new Blob(["before"]));
    const original = vault.folderSnapshot("Old");
    const write = vault.write(note.path, { content: encoder.encode("remote") });
    const stale = vault.deleteFile(note.path, "local", note);

    await write;

    await assert.rejects(stale, /file changed/u);
    await assert.rejects(
        vault.deleteFolder("Old", original),
        /folder changed/u
    );
    assert.equal((await vault.snapshot(note.id))?.text, "remote");

    const confirmed = present(vault.entry(note.id));

    await vault.deleteFile(note.path);
    const replacement = await vault.create(note.path, new Blob(["remote"]));

    await assert.rejects(
        vault.deleteFile(note.path, "local", confirmed),
        /file changed/u
    );

    const beforeFolder = vault.folderSnapshot("Old");
    await vault.createFolder("Old/Empty");

    await assert.rejects(
        vault.deleteFolder("Old", beforeFolder),
        /folder changed/u
    );

    const beforeFile = vault.folderSnapshot("Old");
    await vault.create("Old/B.md", new Blob(["new"]));

    await assert.rejects(
        vault.deleteFolder("Old", beforeFile),
        /folder changed/u
    );

    await vault.deleteFile(note.path, "local", replacement);

    assert.equal(await vault.stat(note.path), undefined);
    assert.ok(await vault.stat("Old/B.md"));
});

test("moves normalize decomposed link targets and leave plain text untouched", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const links = "[literal](Cafe\u0301.pdf) [encoded](Cafe%CC%81.pdf#page)";

    const note = await vault.create("N.md", new Blob([links]));
    const plain = await vault.create("Example.txt", new Blob([links]));
    const pdf = await vault.create("Café.pdf", new Blob());

    assert.deepEqual([...linkedPaths(links, note.path)], [pdf.path]);

    await vault.rename(pdf.path, "Archive/Book.pdf", "local");
    await vault.rename(plain.path, "Archive/Example.txt", "local");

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

    await vault.rename(target.path, "y.bin", "local");

    assert.equal(reads.mock.callCount(), 2);
    assert.deepEqual(
        new Set(reads.mock.calls.map((call) => call.arguments[0])),
        new Set([unused.id, linked.id])
    );
    assert.equal((await vault.snapshot(unused.id))?.text, "[unused]: <y.bin>");
    assert.deepEqual(await backlinks(), [linked.path]);

    await vault.write(linked.path, { content: encoder.encode("No link") });
    assert.deepEqual(await backlinks(), []);

    await vault.deleteFile(unused.path);
    await vault.create(unused.path, new Blob(["[[y.bin]]"]));

    assert.deepEqual(await backlinks(), [unused.path]);
});

test("a warm link index skips unrelated notes and invalidates replaced and moved sources", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    const first = await vault.create("A.md", new Blob(["unrelated"]));
    const second = await vault.create("B.md", new Blob(["unrelated"]));

    await vault.create("x.bin", new Blob());
    await vault.rename("x.bin", "y.bin", "local");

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

    await vault.rename("y.bin", "z.bin", "local");
    assert.equal(reads.length, 0);

    await vault.write(first.path, { content: encoder.encode("[file](z.bin)") });
    await vault.rename("z.bin", "new.bin", "local");

    assert.deepEqual(reads, [first.id]);

    await vault.rename(first.path, "Docs/A.md", "local");
    await vault.rename("new.bin", "last.bin", "local");

    assert.equal(
        (await vault.snapshot(first.id))?.text,
        "[file](<../last.bin>)"
    );
    assert.ok(!reads.includes(second.id));
});

test("batch imports validate all files before publishing a single change", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const batches: string[][] = [];

    vault.onChange = (changes): void => {
        batches.push(changes.map(({ path }) => path));
    };

    const first = { path: "Notes/A.md", blob: new Blob(["A"]) };
    const other = { path: "Notes/B.md", blob: new Blob(["BB"]) };

    await assert.rejects(
        vault.createBatch([first, { ...other, path: "notes/B.md" }]),
        /conflicts/u
    );
    assert.equal(vault.used, 0);
    assert.deepEqual(batches, []);

    await vault.createBatch([first, other]);

    assert.deepEqual(batches, [[first.path, other.path]]);
    assert.equal(vault.used, 3);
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
    await vault.rename("Journal/Log.md", "Archive/Old Log.md", "local");
    await vault.rename("Images/Photo.jpg", "Images/Camp.jpg", "local");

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

        await vault.rename("Old.md", target, "local");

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
    await vault.rename(note.path, "B/Note.md", "local");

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

test("batch moves are atomic and undo restores exact links without losing later edits", async () => {
    const db = await Vault.open(crypto.randomUUID());
    const a = await db.create("A.md", new Blob(["A"]));
    const b = await db.create("B.md", new Blob(["B"]));
    const link = await db.create("Note.md", new Blob(["[A](A.md) [[B]]"]));
    const later = await db.create("Later.md", new Blob(["[A](A.md)"]));
    const conflict = await db.create("Shelf/B.md", new Blob(["Other"]));

    await db.createFolder("Shelf/Nested");

    await assert.rejects(db.moveSelection([a, b], "Shelf"), /conflict/u);
    assert.equal(db.entry(a.id)?.path, a.path);

    await db.deleteFile(conflict.path);

    const actions: (() => Promise<void>)[] = [];

    db.onUndo = (action): void => {
        actions.push(action.run);
    };

    await db.moveSelection([a, b], "Shelf");
    assert.equal(db.entry(b.id)?.path, "Shelf/B.md");

    const changed = present(await db.snapshot(later.id));

    await db.edit(
        later.id,
        changed.entry.revision,
        changed.text + " more text"
    );

    await present(actions[0])();

    assert.equal((await db.snapshot(link.id))?.text, "[A](A.md) [[B]]");
    assert.match((await db.snapshot(later.id))?.text ?? "", /more text$/u);
    assert.equal(db.entry(a.id)?.path, a.path);

    await db.moveSelection([a, b], "Shelf");
    await db.edit(b.id, b.revision, "revised");

    await assert.rejects(present(actions[1])(), /changed/u);
    assert.equal(db.entry(a.id)?.path, "Shelf/A.md");
    assert.equal((await db.snapshot(b.id))?.text, "revised");
});

test("undo restores deleted folder trees, bytes and stars and rejects occupied paths", async () => {
    const db = await Vault.open(crypto.randomUUID());
    const actions: (() => Promise<void>)[] = [];

    db.onUndo = (action): void => {
        actions.push(action.run);
    };

    await db.createFolder("A/Empty");

    const file = await db.create("A/Doc.md", new Blob(["Original"]));
    await db.star(file.path);
    await db.deleteFolder("A");
    await present(actions[2])();

    assert.ok(db.folders.includes("A/Empty"));
    assert.equal(db.entry(file.id)?.starred, true);
    assert.equal((await db.snapshot(file.id))?.text, "Original");

    await db.moveFolder("A", "B");
    await present(actions[3])();

    assert.equal(db.entry(file.id)?.path, "A/Doc.md");

    await db.deleteSelection([file]);
    const replacement = await db.create(file.path, new Blob(["Replacement"]));

    await assert.rejects(present(actions[4])(), /conflict/u);
    assert.equal((await db.snapshot(replacement.id))?.text, "Replacement");
});
