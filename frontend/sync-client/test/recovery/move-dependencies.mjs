import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { vault } from "./fixtures.mjs";

const target = "pending.md";
const edited = "local editor revision";

function rejectUploads(_, options) {
    if (options.body?.has("file")) {
        return new Response("too large", { status: 413 });
    }
}

function moveAndReplace(v, source, text = edited) {
    // Allocate while both originals still exist so neither inode is reused.
    v.edit("temporary.save", text);
    v.move(source, target);
    v.move("temporary.save", target);
}

async function acceptReplacement(v, sources, text = edited) {
    v.intercept = undefined;
    await v.sync();

    const accepted = await v.snapshot();
    assert.deepEqual(
        accepted.documents.map((doc) => doc.path),
        [target]
    );
    assert.equal(
        accepted.documents[0].contentHash,
        createHash("sha256").update(text).digest("hex")
    );

    const writes = v.writes.length;
    await v.restart();

    assert.deepEqual(await v.snapshot(), accepted);
    assert.equal(v.writes.length, writes);
    assert.equal(v.read(target), text);

    for (const source of sources) {
        assert.equal(existsSync(join(v.root, source)), false);
    }
}

test("a rejected atomic save over a tracked file preserves both server originals", async (t) => {
    const v = await vault(t, { "old.md": "source", [target]: "destination" });
    await v.client.start();
    const original = await v.snapshot();

    moveAndReplace(v, "old.md");
    v.intercept = rejectUploads;

    for (const run of [v.sync, v.restart]) {
        await assert.rejects(run(), /413/);

        assert.deepEqual(await v.snapshot(), original);
        assert.equal(v.read(target), edited);
    }

    await acceptReplacement(v, ["old.md"]);
});

test("a peer edit merged into a rejected destination keeps the source live across restarts", async (t) => {
    const v = await vault(t, { "old.md": "source", [target]: "one two three" });
    await v.client.start();
    const original = await v.snapshot();
    const id = await v.id(target);

    moveAndReplace(v, "old.md", "before one two three");
    v.intercept = rejectUploads;
    await assert.rejects(v.sync(), /413/);

    assert.deepEqual(await v.snapshot(), original);

    await v.put(id, target, "one two three after");
    const peer = await v.snapshot();
    const merged = "before one two three after";

    // The first restart merges the edits. The next must recover the hold
    // from the checkpoint even though the remote base is now up to date.
    for (let retry = 0; retry < 2; retry++) {
        await assert.rejects(v.restart(), /413/);

        assert.equal(v.read(target), merged);
        assert.deepEqual(await v.snapshot(), peer);
    }

    await acceptReplacement(v, ["old.md"], merged);

    assert.equal(await v.id(target), id);
});

test("temporarily ignoring a rejected upload keeps its source deletion on hold", async (t) => {
    const v = await vault(t, { "old.md": "source" });
    await v.client.start();
    const original = await v.snapshot();

    moveAndReplace(v, "old.md");
    v.intercept = rejectUploads;
    await assert.rejects(v.sync(), /413/);

    assert.deepEqual(await v.snapshot(), original);

    const writes = v.writes.length;
    await assert.rejects(
        v.client.setSettings({ ignorePatterns: [target] }),
        /Holding deletion/
    );
    await assert.rejects(v.restart(), /Holding deletion/);

    assert.equal(v.writes.length, writes);
    assert.deepEqual(await v.snapshot(), original);
    assert.equal(v.read(target), edited);

    await assert.rejects(v.client.setSettings({ ignorePatterns: [] }), /413/);

    assert.deepEqual(await v.snapshot(), original);
    assert.equal(v.read(target), edited);

    await acceptReplacement(v, ["old.md"]);
});

test("a held deletion survives two independent deletions alongside the same rejected upload", async (t) => {
    const v = await vault(t, {
        "old.md": "source",
        "first.md": "first",
        "second.md": "second"
    });
    await v.client.start();
    const original = (await v.snapshot()).documents.find(
        (doc) => doc.path === "old.md"
    );
    v.writes.length = 0;

    moveAndReplace(v, "old.md");
    v.intercept = rejectUploads;
    await assert.rejects(v.sync(), /413/);

    assert.deepEqual(await v.paths(), ["first.md", "old.md", "second.md"]);

    unlinkSync(join(v.root, "first.md"));
    await assert.rejects(v.restart(), /413/);

    assert.deepEqual(await v.paths(), ["old.md", "second.md"]);

    unlinkSync(join(v.root, "second.md"));
    await assert.rejects(v.sync(), /413/);

    assert.deepEqual((await v.snapshot()).documents, [original]);
    assert.equal(v.read(target), edited);

    await acceptReplacement(v, ["old.md", "first.md", "second.md"]);
});

test("undoing a held deletion establishes coexistence for a later deliberate removal", async (t) => {
    const v = await vault(t, { "old.md": "source" });
    await v.client.start();
    const original = await v.snapshot();

    unlinkSync(join(v.root, "old.md"));
    v.edit("separate.bin", "pending");
    v.intercept = rejectUploads;
    await assert.rejects(v.sync(), /413/);

    assert.deepEqual(await v.snapshot(), original);

    v.edit("old.md", "source");
    await assert.rejects(v.restart(), /413/);

    assert.deepEqual(await v.snapshot(), original);

    unlinkSync(join(v.root, "old.md"));
    await assert.rejects(v.restart(), /413/);

    assert.deepEqual(await v.paths(), []);
    assert.equal(v.read("separate.bin"), "pending");
});

test("replacing a rejected file with a second edited move invalidates earlier coexistence", async (t) => {
    const v = await vault(t, { "old.md": "first", "other.txt": "second" });
    await v.client.start();
    const original = await v.snapshot();

    moveAndReplace(v, "old.md");
    v.intercept = rejectUploads;
    await assert.rejects(v.sync(), /413/);

    assert.deepEqual(await v.snapshot(), original);
    assert.equal(v.read("other.txt"), "second");
    assert.equal(v.read(target), edited);

    const replacement = "revision of the second file";
    moveAndReplace(v, "other.txt", replacement);

    for (const run of [v.restart, v.sync]) {
        await assert.rejects(run(), /413/);

        assert.deepEqual(await v.snapshot(), original);
        assert.equal(v.read(target), replacement);
    }

    await acceptReplacement(v, ["old.md", "other.txt"], replacement);
});

test("an edited copy followed by deletion can replace a rejected upload in place", async (t) => {
    const v = await vault(t, { "old.md": "source" });
    await v.client.start();
    const original = await v.snapshot();

    v.edit(target, "earlier rejected bytes");
    v.intercept = rejectUploads;
    await assert.rejects(v.sync(), /413/);

    assert.deepEqual(await v.snapshot(), original);
    assert.equal(v.read("old.md"), "source");

    const { publicationId } = await v.fs.stat(target);
    v.edit("old.md", edited);
    v.edit(target, v.read("old.md"));
    unlinkSync(join(v.root, "old.md"));

    assert.ok(publicationId);
    assert.equal((await v.fs.stat(target)).publicationId, publicationId);

    for (const run of [v.restart, v.sync]) {
        await assert.rejects(run(), /413/);

        assert.deepEqual(await v.snapshot(), original);
        assert.equal(v.read(target), edited);
    }

    await acceptReplacement(v, ["old.md"]);
});
