import { createRequire } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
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

test("name sanitization must not silently move a file out of sync", async (t) => {
    const v = await vault(
        t,
        { "AUX.md": "mine" },
        { ignorePatterns: ["_AUX.md"] }
    );

    await assert.rejects(v.client.start(), /Ignore rules/);

    assert.equal(v.read("AUX.md"), "mine");
});

test("ignoring one child should not silently freeze a peer edit on a sibling", async (t) => {
    const v = await vault(t, {}, { ignorePatterns: ["**/.DS_Store"] });
    v.mkdir("Test");
    v.edit("Test/.DS_Store", "ignored");
    v.edit("Test/my.md", "first");
    await v.client.start();

    await v.put(await v.id("Test/my.md"), "test/my.md", "second");
    await assert.rejects(v.sync(), /protected local path/);

    assert.equal(v.read("Test/my.md"), "first");
});

test("merge output above the local limit must not silently stall", async (t) => {
    const v = await vault(
        t,
        { "a.md": "one two three" },
        { maxFileSizeMB: 21 / 1024 / 1024 }
    );
    await v.client.start();

    v.edit("a.md", "before one two three");
    await v.put(await v.id("a.md"), "a.md", "one two three after");

    await v.sync();

    assert.deepEqual((await v.paths()).map(v.read).sort(), [
        "before one two three",
        "one two three after"
    ]);
});

test("restoring a version above the local size limit must warn or keep both sides current", async (t) => {
    const v = await vault(t, { "a.md": "long original" });
    await v.client.start();
    const id = await v.id("a.md");
    v.edit("a.md", "short");
    await v.sync();
    await v.client.setSettings({ maxFileSizeMB: 6 / 1024 / 1024 });
    const versions = await v.client.getDocumentHistory(id, 10);

    await assert.rejects(
        v.client.restoreDocumentVersion(
            versions.at(-1),
            versions[0].vaultUpdateId
        ),
        /size limit/
    );

    assert.equal(v.read("a.md"), "short");
    assert.equal((await v.snapshot()).headEventId, 2);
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

test("a peer rename displaces ignored children without publishing them", async (t) => {
    const v = await vault(
        t,
        { "old.md": "remote" },
        {
            ignorePatterns: ["Notes/private.txt"]
        }
    );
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
    assert.deepEqual(await v.paths(), ["Notes", folder]);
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

test("an eligible first download blocked by a protected sibling is reported and retried", async (t) => {
    const v = await vault(t, {}, { ignorePatterns: ["**/.DS_Store"] });
    v.mkdir("Project");
    v.edit("Project/.DS_Store", "local");

    await v.put(randomUUID(), "project/note.md", "remote");
    await assert.rejects(v.client.start(), /protected local path/);

    assert.equal(v.client.lastFailure.path, "project/note.md");
    assert.equal(v.read("Project/.DS_Store"), "local");
    assert.ok(!existsSync(join(v.root, "project/note.md")));

    unlinkSync(join(v.root, "Project/.DS_Store"));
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
    "a nonportable POSIX name is published at its previewed destination",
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
