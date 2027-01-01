import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { vault } from "./fixtures.mjs";

async function timeOutUpload(v) {
    let deliver;
    v.beforePut = (url, options) => {
        deliver = () => fetch(url, { ...options, signal: undefined });
        throw Error("Injected timeout");
    };

    await assert.rejects(v.sync(), /Injected timeout/);
    v.beforePut = undefined;
    return deliver;
}

async function retryBeforeLateDelivery(v, deliver) {
    await v.sync();

    const response = await deliver();
    assert.equal((await response.json()).type, "Conflict");

    await v.restart();
}

for (const draft of ["a.md", "c.md"]) {
    test(
        "a late rename preserves the latest destination " + draft,
        async (t) => {
            const v = await vault(t, { "a.md": "Hello" });
            await v.client.start();
            v.move("a.md", "b.md");
            const deliver = await timeOutUpload(v);

            v.move("b.md", draft);
            await retryBeforeLateDelivery(v, deliver);

            assert.deepEqual(await v.paths(), [draft]);
        }
    );
}

for (const delayed of [false, true]) {
    test(`a restored note survives a timed-out deletion (late commit: ${delayed})`, async (t) => {
        const v = await vault(t, { "note.md": "Hello" });
        await v.client.start();
        const original = await v.id("note.md");
        fs.unlinkSync(join(v.root, "note.md"));
        const deliver = await timeOutUpload(v);

        v.edit("note.md", "Hello");
        if (delayed) {
            await v.sync();
        }

        const response = await deliver();
        assert.equal(
            (await response.json()).type,
            delayed ? "Conflict" : "Deleted"
        );

        await v.restart();

        assert.equal(v.read("note.md"), "Hello");
        assert.deepEqual(await v.paths(), ["note.md"]);
        if (delayed) {
            assert.equal(await v.id("note.md"), original);
        } else {
            assert.notEqual(await v.id("note.md"), original);
        }
    });
}

for (const draft of ["Hello world!", "Hello", null]) {
    test(`a late upload preserves a subsequent edit, revert or delete (${draft})`, async (t) => {
        const v = await vault(t, { "note.md": "Hello" });
        await v.client.start();
        const id = await v.id("note.md");
        v.edit("note.md", "Hello world");
        const deliver = await timeOutUpload(v);

        if (draft === null) {
            fs.unlinkSync(join(v.root, "note.md"));
        } else {
            v.edit("note.md", draft);
        }

        await retryBeforeLateDelivery(v, deliver);

        if (draft === null) {
            assert.deepEqual(await v.paths(), []);
        } else {
            assert.equal(v.read("note.md"), draft);
            assert.equal(
                (await v.snapshot()).headEventId,
                draft === "Hello" ? 1 : 2
            );
        }

        const { sync } = await v.persistence.load();
        assert.equal(
            sync.remoteDocs[id]?.path,
            draft === null ? undefined : "note.md"
        );
        assert.equal(sync.inFlight, undefined);
    });
}

test("each superseded write is cancelled before dispatching its replacement", async (t) => {
    const v = await vault(t, { "note.md": "Hello" });
    await v.client.start();
    v.edit("note.md", "Hello ");
    const first = await timeOutUpload(v);
    v.edit("note.md", "Hello world");
    const deliver = await timeOutUpload(v);

    v.edit("note.md", "Hello world!");
    await retryBeforeLateDelivery(v, deliver);

    assert.equal((await (await first()).json()).type, "Conflict");
    assert.equal(v.statusRequests.length, 2);
    assert.equal(v.read("note.md"), "Hello world!");
});

async function interruptedDownload(t, boundary = "published") {
    const v = await vault(t, { "note.md": "Hello" });
    await v.client.start();
    await v.put(await v.id("note.md"), "note.md", "Hello world");
    v.probes.checkpoint = (label) => {
        if (label === "native:" + boundary + ":note.md") {
            throw Error("Interrupted after publishing");
        }
    };

    await assert.rejects(v.sync(), /Interrupted after publishing/);
    assert.equal(v.read("note.md"), "Hello world");

    delete v.probes.checkpoint;
    return v;
}

for (const edit of ["Hello world!", "Hello"]) {
    test(`recovery respects a local edit after publication (${edit})`, async (t) => {
        const v = await interruptedDownload(t);

        v.edit("note.md", edit);
        await v.restart();

        assert.equal(v.read("note.md"), edit);
        assert.deepEqual(await v.paths(), ["note.md"]);
        assert.equal((await v.snapshot()).headEventId, 3);
    });
}

test("a revert saved by replacing the file survives an ambiguous interrupted download", async (t) => {
    // Stop while the new bytes are visible but before any exclusive-copy
    // acknowledgement. A later edit cannot be assigned to either base yet.
    const v = await interruptedDownload(t, "installed");
    const state = await v.persistence.load();

    assert.equal(state.sync.inFlight[await v.id("note.md")].kind, "write");

    v.edit("replacement.md", "Hello");

    v.move("replacement.md", "note.md");
    await v.restart();

    const paths = await v.paths();
    assert.deepEqual(paths.map(v.read).sort(), ["Hello", "Hello world"]);
});

test("a verified exclusive copy establishes the base before a later replacement save", async (t) => {
    t.mock.method(fs, "linkSync", () => {
        throw Object.assign(Error("unsupported"), { code: "ENOTSUP" });
    });
    const v = await interruptedDownload(t);
    const state = await v.persistence.load();
    const id = await v.id("note.md");

    assert.equal(state.sync.inFlight?.[id], undefined);
    assert.equal(state.sync.docs[id].baseVersion, 2);

    v.edit("replacement.md", "Hello");
    v.move("replacement.md", "note.md");
    await v.restart();

    assert.deepEqual(await v.paths(), ["note.md"]);
    assert.equal(v.read("note.md"), "Hello");
    assert.equal((await v.snapshot()).headEventId, 3);
});

test("an upload committed between the snapshot and resolution forces a fresh scan", async (t) => {
    const v = await vault(t, { "a.md": "Due Monday" });
    await v.client.start();

    const id = await v.id("a.md");
    let deliverOriginal;

    v.edit("a.md", "Due Friday");
    v.beforePut = (url, options) => {
        deliverOriginal = () => fetch(url, options);
        throw Error("Injected timeout");
    };

    await assert.rejects(v.sync(), /Injected timeout/);

    const { requestId } = (await v.persistence.load()).sync.inFlight[id];

    v.beforePut = undefined;
    v.intercept = async (url) => {
        if (!url.includes("/upload-status")) return;

        v.intercept = undefined;

        const response = await deliverOriginal();

        assert.equal((await response.json()).type, "Accepted");

        await v.put(id, "a.md", "Due Tuesday");
    };

    await v.sync();

    assert.equal(v.statusRequests.length, 2);
    assert.equal(v.statusRequests[0].searchParams.get("requestId"), requestId);
    assert.equal(v.writes.length, 2);
    assert.equal(v.read("a.md"), "Due Tuesday");
    assert.equal((await v.snapshot()).headEventId, 3);
    assert.equal((await v.persistence.load()).sync.inFlight, undefined);
});

test("a recovered original with a new ctime does not upload a phantom conflict", async (t) => {
    const v = await vault(t, { "note.bin": "original" });
    await v.client.start();
    await v.put(await v.id("note.bin"), "note.bin", "replacement");

    v.probes.checkpoint = (point) => {
        if (point === "native:captured:note.bin") {
            throw new Error("interrupted before publication");
        }
    };

    await assert.rejects(v.sync(), /interrupted before publication/u);
    delete v.probes.checkpoint;
    await v.restart();

    assert.equal(v.read("note.bin"), "replacement");
    assert.deepEqual(await v.paths(), ["note.bin"]);
    assert.equal((await v.snapshot()).headEventId, 2);
});

test("a linkless restart recognizes an original restored during the new scan", async (t) => {
    const v = await vault(t, { "note.bin": "original" });
    await v.client.start();
    await v.put(await v.id("note.bin"), "note.bin", "replacement");
    let interrupted = false;

    t.mock.method(fs, "linkSync", () => {
        if (interrupted) {
            throw new Error("Rollback interrupted");
        }

        throw Object.assign(Error("unsupported"), { code: "ENOTSUP" });
    });
    v.probes.checkpoint = (point) => {
        if (point === "native:captured:note.bin") {
            interrupted = true;
            throw new Error("Interrupted before publication");
        }
    };

    await assert.rejects(v.sync(), /Rollback interrupted/u);

    assert.ok(
        fs
            .readdirSync(v.root)
            .some((name) => name.startsWith(".vaultlink-hold-"))
    );

    delete v.probes.checkpoint;
    interrupted = false;
    await v.restart();

    assert.equal(v.read("note.bin"), "replacement");
    assert.deepEqual(await v.paths(), ["note.bin"]);
    assert.equal((await v.snapshot()).headEventId, 2);
});

test("a peer deletion after a late committed rename must win over a conflicting retry", async (t) => {
    const v = await vault(t, { "a.md": "old" });
    await v.client.start();
    const id = await v.id("a.md");
    v.move("a.md", "b.md");
    const deliver = await timeOutUpload(v);

    v.intercept = async (url) => {
        if (!url.includes("/upload-status")) return;

        v.intercept = undefined;
        const reply = await (await deliver()).json();
        assert.equal(reply.type, "Accepted");

        await v.put(id, null);
    };

    await v.sync();

    assert.deepEqual(await v.paths(), []);
});

test("a peer rename should survive when our matching rename was never delivered", async (t) => {
    const v = await vault(t, { "a.md": "old" });
    await v.client.start();
    const id = await v.id("a.md");
    v.move("a.md", "b.md");
    await timeOutUpload(v);
    v.move("b.md", "a.md");
    await v.sync();

    await v.put(id, "b.md");
    await v.restart();

    assert.deepEqual(await v.paths(), ["b.md"]);
});

test("a save through an open handle after an incoming rename reaches the server", async (t) => {
    const v = await vault(t, { "a.md": "old" });
    await v.client.start();
    const id = await v.id("a.md");
    const fd = fs.openSync(join(v.root, "a.md"), "r+");
    t.after(() => {
        fs.closeSync(fd);
    });

    await v.put(id, "b.md");
    await v.sync();
    fs.writeSync(fd, "new", 0);
    await v.sync();

    assert.equal(v.read("b.md"), "new");
    assert.deepEqual(await v.paths(), ["b.md"]);

    const [document] = (await v.snapshot()).documents;
    assert.equal(document.documentId, id);
    assert.equal(
        document.contentHash,
        createHash("sha256").update("new").digest("hex")
    );
});

test("a save during a metadata-only rename reaches the server without a watcher", async (t) => {
    const v = await vault(t, { "a.md": "old" });
    await v.client.start();
    v.move("a.md", "b.md");
    v.beforePut = () => {
        v.beforePut = undefined;
        v.edit("b.md", "new");
    };

    await v.sync();

    assert.deepEqual(v.writes, ["a.md", "b.md", "b.md"]);
    assert.equal(v.client.getDocumentSyncingStatus("b.md"), "UP_TO_DATE");

    const document = (await v.snapshot()).documents[0];
    assert.equal(
        document.contentHash,
        createHash("sha256").update("new").digest("hex")
    );
});
