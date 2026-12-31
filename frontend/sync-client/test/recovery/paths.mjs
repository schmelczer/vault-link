import { createRequire } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { vault, full } from "./fixtures.mjs";

const load = createRequire(import.meta.url);

test("an edited move rejected with 413 should leave a live server copy", async (t) => {
    const v = await vault(t, { "a.md": "first" });
    await v.client.start();

    v.move("a.md", "b.md");
    v.edit("b.md", "newer large");
    v.intercept = (_, options) =>
        options.body?.has("file")
            ? new Response("too large", { status: 413 })
            : undefined;

    await assert.rejects(v.sync(), /413/);

    assert.equal((await v.paths()).length, 1);
});

test("restoring a larger version updates the local file and the server", async (t) => {
    const v = await vault(t, { "a.md": "long original" });
    await v.client.start();
    const id = await v.id("a.md");
    v.edit("a.md", "short");
    await v.sync();
    const versions = await v.client.getDocumentHistory(id, 10);

    await v.client.restoreDocumentVersion(
        versions.at(-1),
        versions[0].vaultUpdateId
    );
    await v.sync();

    assert.equal(v.read("a.md"), "long original");
    assert.equal((await v.snapshot()).headEventId, 3);
});

test("a source edit during move staging must not publish an extra stale copy", async (t) => {
    const v = await vault(t, { "a.md": "original" });
    await v.client.start();
    await v.put(await v.id("a.md"), "b.md");

    v.probes.checkpoint = (label) => {
        if (label === "native:move-staged:a.md->b.md") {
            v.edit("a.md", "concurrent");
            delete v.probes.checkpoint;
        }
    };

    await v.sync();

    assert.equal(v.read("b.md"), "concurrent");
    assert.deepEqual(await v.paths(), ["b.md"]);
});

test(
    "an unsupported POSIX name must not starve ordinary uploads",
    { skip: process.platform === "win32" },
    async (t) => {
        const v = await vault(t, { "bad\\name": "old", "good.md": "new" });

        await v.client.start();

        assert.ok((await v.paths()).includes("good.md"));
    }
);

test("a blocked move recovery should still permit independent uploads", async (t) => {
    const v = await vault(t, { "a.md": "old" });
    await v.client.start();
    await v.put(await v.id("a.md"), "b.md");
    v.probes.checkpoint = (label) => {
        if (label.startsWith("native:unlinked")) throw full();
    };

    await assert.rejects(v.sync(), /Insufficient storage|Out of space/);
    delete v.probes.checkpoint;
    v.edit("z.md", "small");

    const io = load("node:fs/promises");
    const copy = io.copyFile;
    io.copyFile = async () => {
        throw full();
    };

    try {
        await assert.rejects(v.sync(), /Insufficient storage/);
    } finally {
        io.copyFile = copy;
    }

    assert.ok((await v.paths()).includes("z.md"));

    await v.restart();

    assert.equal(v.read("b.md"), "old");
    assert.deepEqual(await v.paths(), ["b.md", "z.md"]);
});

test("an exact name and byte match should beat an earlier case alias", async (t) => {
    const { require: loadTs } = load("tsx/cjs/api");
    const { MemoryDisk, bytes } = loadTs("../test-helpers.ts", import.meta.url);
    const disk = new MemoryDisk();
    await disk.userWrite("Note.md", bytes("unrelated"));
    await disk.userWrite("note.md", bytes("server"));

    const v = await vault(t, {}, {}, disk);
    const id = randomUUID();
    await v.put(id, "note.md", "server");

    await v.client.start();

    const original = (await v.snapshot()).documents.find(
        (d) => d.documentId === id
    );
    assert.equal(original.path, "note.md");
    assert.equal(original.contentVersion, 1);
});

for (const matching of [true, false]) {
    test(
        "multiple aliases without an exact name require a unique byte match (" +
            matching +
            ")",
        async (t) => {
            const { require: loadTs } = load("tsx/cjs/api");
            const { MemoryDisk, bytes } = loadTs(
                "../test-helpers.ts",
                import.meta.url
            );
            const disk = new MemoryDisk();
            await disk.userWrite("NOTE.md", bytes("unrelated"));
            await disk.userWrite(
                "Note.md",
                bytes(matching ? "server" : "other")
            );

            const v = await vault(t, {}, {}, disk);
            const id = randomUUID();
            await v.put(id, "note.md", "server");

            await v.client.start();
            await v.restart();

            const { documents } = await v.snapshot();
            const original = documents.find((doc) => doc.documentId === id);
            assert.equal(original.contentVersion, 1);
            assert.equal(original.path, "note.md");
            assert.equal(documents.length, matching ? 2 : 3);
        }
    );
}

test("an empty local directory should not rename a remote document for every peer", async (t) => {
    const v = await vault(t);
    const id = randomUUID();
    v.mkdir("a.md");
    await v.put(id, "a.md", "remote");

    await v.client.start();
    await v.restart();

    assert.equal(v.read("a.md"), "remote");
    assert.equal((await v.fs.stat(`a.md (conflict ${id})`)).kind, "directory");
    assert.deepEqual(await v.paths(), ["a.md"]);
    assert.equal((await v.snapshot()).headEventId, 1);
});

test("a peer rename displaces a folder and publishes its children", async (t) => {
    const v = await vault(t, { "old.md": "remote" });

    await v.client.start();
    const id = await v.id("old.md");
    const folder = `Notes (conflict ${id})`;
    v.mkdir("Notes");
    v.mkdir("Notes/Empty");
    v.edit("Notes/private.txt", "private");
    v.edit(folder, "occupied");
    await v.put(id, "Notes");

    await v.sync();
    await v.restart();

    assert.equal(v.read("Notes"), "remote");
    assert.equal(v.read(folder), "occupied");
    assert.equal(v.read(folder + " (1)/private.txt"), "private");
    assert.equal((await v.fs.stat(folder + " (1)/Empty")).kind, "directory");
    assert.deepEqual(await v.paths(), [
        "Notes",
        folder,
        folder + " (1)/private.txt"
    ]);
    assert.equal(await v.id("Notes"), id);
});

test("a move into an already listed directory is one rename, even without a watcher", async (t) => {
    const v = await vault(t);
    v.mkdir("a");
    v.mkdir("z");
    v.edit("a/original.md", "still present");
    await v.client.start();
    const id = await v.id("a/original.md");
    const io = load("node:fs/promises");
    const readdir = io.readdir;
    let moved = false;

    t.mock.method(io, "readdir", async (dir, ...args) => {
        const names = await readdir(dir, ...args);

        if (dir === v.root) {
            names.sort();
        } else if (dir === join(v.root, "z") && !moved) {
            v.move("a/original.md", "z/moved.md");
            moved = true;
        }

        return names;
    });

    await v.sync();

    assert.ok(moved);
    assert.deepEqual(v.writes, ["a/original.md", "z/moved.md"]);
    assert.equal(await v.id("z/moved.md"), id);
    assert.equal((await v.snapshot()).headEventId, 2);
});

test("an empty case alias cannot rename an incoming parent on the next pass", async (t) => {
    const v = await vault(t);
    v.mkdir("project");

    const id = randomUUID();
    await v.put(id, "Project/note.md", "existing");
    await v.client.start();
    await v.sync();

    assert.equal(v.read("Project/note.md"), "existing");
    assert.equal(await v.id("Project/note.md"), id);
    assert.equal((await v.snapshot()).headEventId, 1);
    assert.deepEqual(v.writes, []);
});

test("a first download blocked by a hard-linked sibling is reported and retried", async (t) => {
    const v = await vault(t);
    v.mkdir("Project");
    v.edit("Project/file", "local");
    linkSync(join(v.root, "Project/file"), join(v.root, "Project/other"));

    await v.put(randomUUID(), "project/note.md", "remote");
    await assert.rejects(v.client.start(), /protected local path/);

    assert.equal(v.client.lastFailure.path, "project/note.md");
    assert.equal(v.read("Project/file"), "local");
    assert.ok(!existsSync(join(v.root, "project/note.md")));

    unlinkSync(join(v.root, "Project/file"));
    unlinkSync(join(v.root, "Project/other"));
    await v.sync();

    assert.equal(v.read("project/note.md"), "remote");
    assert.deepEqual(v.writes, []);
});

for (const file of ["unrelated.bin", "possible-move.md", "possible-move.bin"]) {
    test(
        "failed new upload " + file + " holds only plausible edited moves",
        async (t) => {
            const v = await vault(t, { "old.md": "old" });
            await v.client.start();
            v.edit(file, "too large");
            v.intercept = (_, options) =>
                options.body &&
                JSON.parse(options.body.get("metadata")).path === file
                    ? new Response("too large", { status: 413 })
                    : undefined;

            if (file === "unrelated.bin") {
                // Only this upload was seen while old.md still existed.
                await assert.rejects(v.sync(), /413/);
                assert.deepEqual(await v.paths(), ["old.md"]);
            }

            v.edit("safe.md", "saved");
            unlinkSync(join(v.root, "old.md"));

            await assert.rejects(v.sync(), /413/);
            await assert.rejects(v.restart(), /413/);

            if (file === "unrelated.bin") {
                assert.deepEqual(await v.paths(), ["safe.md"]);
            } else {
                assert.deepEqual(await v.paths(), ["old.md", "safe.md"]);
                assert.ok(
                    v.client.history.entries.some(
                        (entry) =>
                            entry.error?.action === "awaitUpload" &&
                            entry.error.path === "old.md" &&
                            entry.error.upload === file
                    )
                );
            }

            v.intercept = undefined;
            await v.sync();

            assert.deepEqual(await v.paths(), [file, "safe.md"].sort());
        }
    );
}

test("a missing child volume stops deletions across restart", async (t) => {
    const v = await vault(t);
    v.mkdir("mounted");
    v.edit("mounted/note.md", "keep");
    await v.client.start();
    const id = await v.id("mounted/note.md");
    const state = await v.persistence.load();
    const file = state.sync.docs[id];
    const original = file.publicationId;

    // Simulate the device recorded while the child volume was mounted.
    file.publicationId = original.replace(/^[^:]+/u, "99999999999999999999");
    await v.persistence.save(state);
    unlinkSync(join(v.root, "mounted/note.md"));

    await assert.rejects(v.restart(), /Volume changed/);

    assert.equal(v.client.lastFailure.action, "checkVolume");
    assert.equal(await v.id("mounted/note.md"), id);
    assert.deepEqual(v.writes, ["mounted/note.md"]);

    file.publicationId = original;
    await v.persistence.save(state);
    await v.restart();

    assert.deepEqual(await v.paths(), []);
});

test(
    "a nonportable POSIX name is published once at its sanitized path",
    { skip: process.platform === "win32" },
    async (t) => {
        const v = await vault(t, { "a:b.txt": "original" });

        await v.client.start();
        await v.restart();

        assert.equal(v.read("a_b.txt"), "original");
        assert.deepEqual(await v.paths(), ["a_b.txt"]);
        assert.deepEqual(v.writes, ["a_b.txt"]);
    }
);

test("first sync preserves local files that conflict with a server file or folder", async (t) => {
    const v = await vault(t, { "local.bin": "mine", folder: "blocked" });
    await v.put(randomUUID(), "local.bin", "theirs");
    await v.put(randomUUID(), "folder/note.md", "server");

    await v.client.start();

    assert.equal(v.writes.length, 2);
    const [folder, local] = v.writes.toSorted();
    assert.match(folder, /^folder \(conflict [a-f0-9-]{36}\)$/u);
    assert.match(local, /^local \(conflict [a-f0-9-]{36}\)\.bin$/u);
    assert.equal(v.read(folder), "blocked");
    assert.equal(v.read(local), "mine");
    assert.equal(v.read("local.bin"), "theirs");
    assert.equal(v.read("folder/note.md"), "server");
});

test("a folder move and an unrelated deletion should finish in the same attempt", async (t) => {
    const v = await vault(t, { c: "old" });
    await v.client.start();
    await v.put(randomUUID(), "a", "peer");
    unlinkSync(join(v.root, "c"));
    v.mkdir("a");
    v.edit("a/b", "draft");

    await v.sync();

    const files = await v.paths();
    assert.ok(!files.includes("c"));
    assert.ok(files.some((p) => p.endsWith("/b")));
});

test("a blocked download should keep automatic retry even with an unrelated 413", async (t) => {
    const v = await vault(t);
    await v.client.start();
    v.mkdir("A");
    v.edit("A/file", "local");
    linkSync(join(v.root, "A/file"), join(v.root, "A/other"));
    await v.put(randomUUID(), "a/b", "peer");
    v.edit("z", "new");

    v.intercept = (url, options) =>
        options.method === "PUT"
            ? new Response("", { status: 413 })
            : undefined;

    await assert.rejects(v.sync());

    assert.equal(v.client.lastFailure?.retry, "automatic");
});

test("a hard link occupying the first download must surface a blocked path", async (t) => {
    const v = await vault(t, { other: "ordinary" });
    linkSync(join(v.root, "other"), join(v.root, "file.md"));
    await v.put(randomUUID(), "file.md", "incoming");

    await assert.rejects(v.client.start(), /protected local path/u);

    assert.equal(v.client.lastFailure?.path, "file.md");
});

test("trash restore must refuse an unsynced local occupant", async (t) => {
    const v = await vault(t, { "one.md": "old" });
    await v.client.start();
    await v.put(await v.id("one.md"), null);
    await v.sync();
    const [entry] = (await v.client.getTrash()).documents;
    v.edit("one.md", "new");

    await assert.rejects(v.client.restoreDeletedDocument(entry));

    assert.equal(v.read("one.md"), "new");
    assert.deepEqual(await v.paths(), []);
    assert.equal(
        (await v.client.getTrash()).documents[0].deletedVersion,
        entry.deletedVersion
    );
});

test("a restore cannot overwrite client metadata", async (t) => {
    const v = await vault(t);
    const id = randomUUID();
    await v.put(id, "note.md", "large");
    await v.put(id, null);
    await v.client.start();
    const [entry] = (await v.client.getTrash()).documents;

    await assert.rejects(
        v.client.restoreDeletedDocument(entry, ".vaultlink/state.sqlite"),
        /reserved/u
    );

    assert.deepEqual(await v.paths(), []);
    assert.equal(
        (await v.client.getTrash()).documents[0].deletedVersion,
        entry.deletedVersion
    );
});

test("first sync uploads local text over empty server text", async (t) => {
    const v = await vault(t, { "a.md": "local" });
    await v.put(randomUUID(), "a.md", "");

    await v.client.start();

    assert.deepEqual(v.writes, ["a.md"]);
    assert.equal(v.read("a.md"), "local");
    assert.equal((await v.snapshot()).documents[0].contentSize, 5);
});
