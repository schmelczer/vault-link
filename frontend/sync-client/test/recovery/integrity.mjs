import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFileSync, readdirSync } from "node:fs";
import { vault, StreamingFiles } from "./fixtures.mjs";

test("a corrupt streamed download leaves neither a published file nor a staging file", async (t) => {
    const v = await vault(t);
    v.fs.streams = new StreamingFiles(v.root).streams;
    await v.client.start();
    await v.put(randomUUID(), "note.bin", "right");
    v.intercept = (url) =>
        url.includes("/versions/") ? new Response("wrong") : undefined;

    await assert.rejects(v.sync(), /saved digest/);

    assert.deepEqual(readdirSync(v.root), []);

    v.intercept = undefined;
    await v.sync();

    assert.equal(v.read("note.bin"), "right");
});

test("a short success response cannot be accepted as the current version", async (t) => {
    const v = await vault(t, { "a.bin": "before" });
    await v.client.start();
    await v.put(await v.id("a.bin"), "a.bin", "a long new body");
    v.intercept = (url) =>
        url.includes("/versions/") ? new Response("a lon") : undefined;

    await assert.rejects(v.sync(), /Unexpected document length|saved digest/);
    v.intercept = undefined;
    await v.restart();

    assert.equal(v.read("a.bin"), "a long new body");
});

test("a same-size substitution cannot replace a local file or be restored into history", async (t) => {
    const v = await vault(t, { "a.md": "first" });
    await v.client.start();
    const id = await v.id("a.md");
    await v.put(id, "a.md", "later");
    v.intercept = (url) =>
        url.includes("/versions/") ? new Response("wrong") : undefined;

    await assert.rejects(v.sync(), /saved digest/);
    assert.equal(v.read("a.md"), "first");

    v.intercept = undefined;
    await v.restart();
    const versions = await v.client.getDocumentHistory(id, 10);
    v.intercept = (url) =>
        url.includes("/versions/1/") ? new Response("wrong") : undefined;

    await assert.rejects(
        v.client.restoreDocumentVersion(
            versions.at(-1),
            versions[0].vaultUpdateId
        ),
        /saved digest/
    );

    assert.equal((await v.snapshot()).headEventId, 2);
    assert.equal(v.read("a.md"), "later");
});

test("a substituted common ancestor cannot produce a committed merge", async (t) => {
    const v = await vault(t, { "a.md": "first\nlast" });
    await v.client.start();

    v.edit("a.md", "first\nLOCAL");
    await v.put(await v.id("a.md"), "a.md", "REMOTE\nlast");
    v.intercept = (url) =>
        url.includes("/versions/1/") ? new Response("xxxxxxxxxx") : undefined;

    await assert.rejects(v.sync(), /Unexpected document length|saved digest/);
    v.intercept = undefined;
    await v.restart();

    assert.equal(v.read("a.md"), "REMOTE\nLOCAL");
});

test("a short history read must not be promoted to a new live version", async (t) => {
    const v = await vault(t, { "a.md": "long original" });
    await v.client.start();
    const id = await v.id("a.md");
    v.edit("a.md", "current");
    await v.sync();
    const versions = await v.client.getDocumentHistory(id, 10);
    v.intercept = (url) =>
        url.includes("/versions/1/") ? new Response("lon") : undefined;

    await assert.rejects(
        v.client.restoreDocumentVersion(
            versions.at(-1),
            versions[0].vaultUpdateId
        ),
        /Incomplete document version/
    );
    v.intercept = undefined;
    await v.client.waitUntilFinished();

    assert.equal((await v.snapshot()).headEventId, 2);
    assert.equal(v.read("a.md"), "current");
});

for (const evidence of [
    "none",
    "identity only",
    "coarse timestamp only",
    "coarse timestamp and identity"
]) {
    test(
        "recovery preserves a revert with limited revision evidence (" +
            evidence +
            ")",
        async (t) => {
            const v = await vault(t, { "a.md": "base" });
            const list = v.fs.listFilesRecursively.bind(v.fs);
            v.fs.listFilesRecursively = async (options) => {
                const listing = await list(options);

                for (const { stat } of listing.files) {
                    if (evidence.startsWith("coarse timestamp")) {
                        stat.fingerprint = "same";
                    } else {
                        delete stat.fingerprint;
                    }

                    if (
                        evidence === "none" ||
                        evidence === "coarse timestamp only"
                    ) {
                        delete stat.publicationId;
                    }
                }

                return listing;
            };

            await v.client.start();
            await v.put(await v.id("a.md"), "a.md", "peer");
            const update = v.fs.writeIfUnchanged.bind(v.fs);
            v.fs.writeIfUnchanged = async (...args) => {
                await update(...args);
                throw Error("Interrupted");
            };

            await assert.rejects(v.sync(), /Interrupted/);
            assert.equal(v.read("a.md"), "peer");

            v.edit("a.md", "base");
            v.fs.writeIfUnchanged = update;
            await v.restart();

            assert.ok((await v.paths()).map(v.read).includes("base"));
        }
    );
}

test("a missed equal-length edit with a coarse fingerprint must eventually be detected", async (t) => {
    const v = await vault(t, { "a.md": "base" });
    const list = v.fs.listFilesRecursively.bind(v.fs);
    v.fs.listFilesRecursively = async (options) => {
        const listing = await list(options);

        for (const { stat } of listing.files) stat.fingerprint = "same";

        return listing;
    };

    await v.client.start();

    v.edit("a.md", "edit");
    await v.restart();
    await v.sync();

    assert.equal((await v.snapshot()).headEventId, 2);
});

test("incoming replacements and deletions leave only the synced files on disk", async (t) => {
    const v = await vault(t, { "note.md": "original", "image.bin": "photo" });

    await v.client.start();
    await v.put(await v.id("note.md"), "note.md", "replacement");
    await v.put(await v.id("image.bin"), null);

    await v.sync();

    assert.equal(v.read("note.md"), "replacement");
    assert.deepEqual(readdirSync(v.root), ["note.md"]);

    await v.restart();

    assert.deepEqual(await v.paths(), ["note.md"]);
    assert.deepEqual(readdirSync(v.root), ["note.md"]);
});

test("a denied replacement retries after restart without blocking independent uploads", async (t) => {
    const v = await vault(t, { "a.bin": "original" });

    await v.client.start();
    await v.put(await v.id("a.bin"), "a.bin", "replacement");
    v.edit("other.md", "independent");

    const write = v.fs.writeIfUnchanged.bind(v.fs);
    const mock = t.mock.method(
        v.fs,
        "writeIfUnchanged",
        async (path, ...args) => {
            if (path === "a.bin") {
                throw Object.assign(new Error("Read-only"), { code: "EACCES" });
            }

            return write(path, ...args);
        }
    );

    await assert.rejects(v.sync(), /permissions/);
    await assert.rejects(v.restart(), /permissions/);

    assert.equal(v.read("a.bin"), "original");
    assert.deepEqual(await v.paths(), ["a.bin", "other.md"]);

    mock.mock.restore();

    await v.sync();

    assert.equal(v.read("a.bin"), "replacement");
});

test("a failed deletion blocks dependent downloads and permits independent uploads", async (t) => {
    const v = await vault(t, { "note.md": "original" });

    await v.client.start();
    await v.put(await v.id("note.md"), null);
    await v.put(randomUUID(), "note.md", "new owner");
    v.edit("other.md", "independent");

    const failure = t.mock.method(v.fs, "deleteIfUnchanged", async () => {
        throw Object.assign(new Error("Out of space"), { code: "ENOSPC" });
    });

    await assert.rejects(v.sync(), /storage/);

    assert.equal(v.read("note.md"), "original");
    assert.deepEqual(await v.paths(), ["note.md", "other.md"]);

    failure.mock.restore();

    await v.sync();

    assert.equal(v.read("note.md"), "new owner");
});

test("a read-only destination defers its dependent move", async (t) => {
    const v = await vault(t, { "old.md": "original" });

    await v.client.start();
    const id = await v.id("old.md");
    await v.put(id, "moved.md", "replacement");
    await v.put(randomUUID(), "old.md", "new owner");
    v.edit("independent.md", "local edit");

    const denied = t.mock.method(v.fs, "writeIfUnchanged", async () => {
        throw Object.assign(new Error("Read-only"), { code: "EACCES" });
    });

    await assert.rejects(v.sync(), /permissions/);
    await assert.rejects(v.sync(), /permissions/);

    assert.equal(v.read("old.md"), "original");
    assert.equal(await v.fs.stat("moved.md"), undefined);
    assert.ok((await v.paths()).includes("independent.md"));

    denied.mock.restore();

    await v.sync();

    assert.equal(v.read("old.md"), "new owner");
    assert.equal(v.read("moved.md"), "replacement");
    assert.equal(await v.id("moved.md"), id);
});

test("a new byte sequence must survive a text replacement", async (t) => {
    const v = await vault(t, { "a.md": "\uFFFD" });
    await v.client.start();
    await v.put(await v.id("a.md"), "a.md", "peer");
    const changed = Buffer.from([0xff]);
    let injected = false;

    const update = v.fs.writeIfUnchanged.bind(v.fs);

    v.fs.writeIfUnchanged = async (...args) => {
        if (!injected && args[0] === "a.md") {
            injected = true;
            v.edit("a.md", changed);
        }

        return update(...args);
    };

    await v.sync();

    assert.ok(injected);

    const files = readdirSync(v.root).filter((p) => p.endsWith(".md"));
    const copies = files.map((p) => readFileSync(join(v.root, p)));

    assert.ok(
        copies.some((bytes) => bytes.equals(changed)),
        "Concurrent FF byte disappeared from disk"
    );
});

test("a single denied move should allow an unrelated upload to finish", async (t) => {
    const v = await vault(t, { a: "old" });
    await v.client.start();
    await v.put(await v.id("a"), "b");
    v.edit("c", "new");

    const denied = t.mock.method(v.fs, "recoverableRename", async () => {
        throw Object.assign(new Error("read-only"), { code: "EACCES" });
    });

    await assert.rejects(
        v.sync(),
        (error) => error.failure?.action === "checkPermissions"
    );

    assert.equal(v.client.lastFailure.path, "b");
    assert.ok((await v.paths()).includes("c"), "Independent upload starved");

    v.edit("d", "another edit");
    await assert.rejects(
        v.restart(),
        (error) => error.failure?.action === "checkPermissions"
    );

    assert.equal(v.client.lastFailure.path, "b");
    assert.ok((await v.paths()).includes("d"));

    denied.mock.restore();
    await v.sync();

    assert.equal(v.read("b"), "old");
    assert.deepEqual(await v.paths(), ["b", "c", "d"]);
});
