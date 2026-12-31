import { testId } from "../../sync-client/test/values";
import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { FileKind, parseRelativePath } from "sync-client";
import { Vault } from "../src/storage";
import { encoder } from "../src/files";
import { resolveDestination } from "../../sync-client/src/file-operations/file-paths";
import { present } from "./vault-helpers";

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
        ["trips/other", `trips (conflict ${testId("remote")})/other`],
        [
            "Trips/PLANS/Ideas",
            `Trips/PLANS/Ideas (conflict ${testId("remote")})`
        ]
    ] as const) {
        const { path } = await resolveDestination(
            reopened,
            {},
            testId("remote"),
            parseRelativePath(wanted)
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
