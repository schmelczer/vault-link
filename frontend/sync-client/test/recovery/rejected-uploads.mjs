import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { vault } from "./fixtures.mjs";

const previous = "last accepted version";
const replacement = "edited and saved locally";

function rejectContent(_, options) {
    if (options.body?.has("file")) {
        return new Response("too large", { status: 413 });
    }
}

function hash(text) {
    return createHash("sha256").update(text).digest("hex");
}

function moveAndSave(v, path) {
    v.move("old.md", path);

    // An editor replaces the moved file with a new inode.
    v.edit("temporary.save", replacement);
    v.move("temporary.save", path);
}

function replaceWithFolder(v) {
    unlinkSync(join(v.root, "old.md"));
    v.mkdir("old.md");
    v.edit("old.md/note.md", replacement);
}

async function assertConverged(v, files) {
    v.intercept = undefined;
    await v.sync();

    const accepted = await v.snapshot();
    assert.deepEqual(
        accepted.documents.map((doc) => doc.path).sort(),
        Object.keys(files).sort()
    );

    for (const doc of accepted.documents) {
        assert.equal(doc.contentHash, hash(files[doc.path]));
        assert.equal(v.read(doc.path), files[doc.path]);
    }

    const writes = v.writes.length;
    await v.restart();

    assert.deepEqual(await v.snapshot(), accepted);
    assert.equal(v.writes.length, writes);

    for (const [path, text] of Object.entries(files)) {
        assert.equal(v.read(path), text);
    }
}

for (const path of ["new.md", "new.txt", "old.md/note.md"]) {
    test(`a rejected replacement at ${path} keeps the last accepted bytes live across restart`, async (t) => {
        const v = await vault(t, { "old.md": previous });
        await v.client.start();
        const original = await v.snapshot();

        if (path === "old.md/note.md") {
            replaceWithFolder(v);
        } else {
            moveAndSave(v, path);
        }

        v.intercept = rejectContent;

        for (const run of [v.sync, v.restart]) {
            await assert.rejects(run(), /413/);

            assert.deepEqual(await v.snapshot(), original);
            assert.equal(v.read(path), replacement);
        }

        v.edit(path, "later local edit");
        await assertConverged(v, { [path]: "later local edit" });
    });
}

test("replacing a folder with one rejected file preserves every original child", async (t) => {
    const v = await vault(t);
    v.mkdir("notes");
    v.edit("notes/first.md", "first");
    v.edit("notes/second.md", "second");
    await v.client.start();
    const original = await v.snapshot();

    v.edit("temporary.save", replacement);
    unlinkSync(join(v.root, "notes/first.md"));
    unlinkSync(join(v.root, "notes/second.md"));
    rmdirSync(join(v.root, "notes"));
    v.move("temporary.save", "notes");
    v.intercept = rejectContent;

    for (const run of [v.sync, v.restart]) {
        await assert.rejects(run(), /413/);

        assert.deepEqual(await v.snapshot(), original);
        assert.equal(v.read("notes"), replacement);
    }

    await assertConverged(v, { notes: replacement });
});

test("a successful sibling cannot release a deletion while another child is rejected", async (t) => {
    const v = await vault(t, { "old.md": previous });
    await v.client.start();
    const [original] = (await v.snapshot()).documents;

    replaceWithFolder(v);
    v.edit("old.md/first.md", "small");
    v.intercept = (url, options) =>
        options.body?.get("sha256") === hash(replacement)
            ? rejectContent(url, options)
            : undefined;

    for (const run of [v.sync, v.restart]) {
        await assert.rejects(run(), /413/);

        const { documents } = await v.snapshot();
        assert.deepEqual(
            documents.find((doc) => doc.path === "old.md"),
            original
        );
        assert.equal(v.read("old.md/first.md"), "small");
        assert.equal(v.read("old.md/note.md"), replacement);
    }

    await assertConverged(v, {
        "old.md/first.md": "small",
        "old.md/note.md": replacement
    });
});

for (const deleted of [false, true]) {
    test(
        deleted
            ? "a peer deleting the temporary upload after a lost reply cannot erase the local child"
            : "a lost reply while staging a child recovers without duplicate uploads",
        async (t) => {
            const v = await vault(t, { "old.md": previous });
            await v.client.start();
            const [original] = (await v.snapshot()).documents;

            replaceWithFolder(v);
            v.beforePut = (_, options) => {
                if (options.body.has("file")) {
                    v.dropNextReply = true;
                    v.beforePut = undefined;
                }
            };

            await assert.rejects(v.sync(), /Injected lost reply/);

            const { documents } = await v.snapshot();
            assert.deepEqual(
                documents.find((doc) => doc.path === "old.md"),
                original
            );
            assert.equal(v.read("old.md/note.md"), replacement);

            const staged = documents.find(
                (doc) => doc.contentHash === hash(replacement)
            );
            assert.ok(staged);

            if (deleted) {
                await v.put(staged.documentId, null);
            }

            let repeatedUploads = 0;
            v.beforePut = (_, options) => {
                if (options.body.has("file")) repeatedUploads++;
            };

            await v.restart();
            await assertConverged(v, { "old.md/note.md": replacement });

            const id = await v.id("old.md/note.md");
            if (deleted) {
                assert.notEqual(id, staged.documentId);
            } else {
                assert.equal(id, staged.documentId);
                assert.equal(repeatedUploads, 0);
            }
        }
    );
}

test("a failed upload seen alongside an existing file allows its later deletion across restart", async (t) => {
    const v = await vault(t, { "old.md": previous });
    await v.client.start();
    const id = await v.id("old.md");

    v.edit("separate.md", replacement);
    v.intercept = rejectContent;
    await assert.rejects(v.sync(), /413/);

    assert.equal(await v.id("old.md"), id);
    assert.equal(v.read("old.md"), previous);

    unlinkSync(join(v.root, "old.md"));

    await assert.rejects(v.restart(), /413/);

    assert.deepEqual(await v.paths(), []);

    await assert.rejects(v.sync(), /413/);

    assert.deepEqual(await v.paths(), []);
    assert.equal(v.read("separate.md"), replacement);

    await assertConverged(v, { "separate.md": replacement });
});

test("a peer edit just before deleting the original preserves both versions of a file-to-folder change", async (t) => {
    const v = await vault(t, { "old.md": previous });
    await v.client.start();
    const id = await v.id("old.md");

    replaceWithFolder(v);
    let stagedBeforeDelete = false;
    v.beforePut = async (url, options) => {
        const { path } = JSON.parse(options.body.get("metadata"));
        if (path !== null || !url.endsWith("/documents/" + id)) return;

        v.beforePut = undefined;
        const { documents } = await v.snapshot();
        stagedBeforeDelete = documents.some(
            (doc) => doc.contentHash === hash(replacement)
        );
        await v.put(id, "old.md", "peer edit");
    };

    await v.sync();

    assert.ok(stagedBeforeDelete);
    const { documents } = await v.snapshot();
    const peer = documents.find((doc) => doc.documentId === id);
    const local = documents.find(
        (doc) => doc.contentHash === hash(replacement)
    );
    assert.ok(peer);
    assert.ok(local);
    assert.equal(peer.contentHash, hash("peer edit"));

    await assertConverged(v, {
        [peer.path]: "peer edit",
        [local.path]: replacement
    });
});

for (const lostPath of [null, "old.md/note.md"]) {
    const operation = lostPath === null ? "removal" : "final rename";

    test(`a lost ${operation} reply after staging never repeats the content upload`, async (t) => {
        const v = await vault(t, { "old.md": previous });
        await v.client.start();
        replaceWithFolder(v);
        const uploads = [];
        v.beforePut = (_, options) => {
            if (options.body.has("file")) {
                uploads.push(options.body.get("sha256"));
            }
        };
        v.intercept = async (url, options) => {
            if (options.method !== "PUT") return;

            const { path } = JSON.parse(options.body.get("metadata"));
            if (path !== lostPath) return;

            const response = await fetch(url, options);
            const reply = await response.json();
            assert.equal(
                reply.type,
                lostPath === null ? "Deleted" : "Accepted"
            );

            throw Error("Lost acknowledgement");
        };

        await assert.rejects(v.sync(), /Lost acknowledgement/);

        const [uploaded] = (await v.snapshot()).documents;
        assert.equal(uploaded.contentHash, hash(replacement));
        assert.equal(v.read("old.md/note.md"), replacement);

        v.intercept = undefined;
        await v.restart();
        await assertConverged(v, { "old.md/note.md": replacement });

        assert.deepEqual(uploads, [hash(replacement)]);
        assert.equal(await v.id("old.md/note.md"), uploaded.documentId);
    });
}

test("an edit by a peer survives a rejected replacement and retry", async (t) => {
    const v = await vault(t, { "old.md": previous });
    await v.client.start();
    const id = await v.id("old.md");

    moveAndSave(v, "new.txt");
    v.intercept = rejectContent;
    await assert.rejects(v.sync(), /413/);

    assert.deepEqual(await v.paths(), ["old.md"]);

    await v.put(id, "old.md", "peer edit");
    await assert.rejects(v.restart(), /413/);

    assert.equal(await v.id("old.md"), id);
    assert.equal(v.read("old.md"), "peer edit");
    assert.equal(v.read("new.txt"), replacement);

    await assertConverged(v, { "new.txt": replacement, "old.md": "peer edit" });
    assert.equal(await v.id("old.md"), id);
});
