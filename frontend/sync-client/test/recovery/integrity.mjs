import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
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
            const update = v.fs.atomicUpdateText.bind(v.fs);
            v.fs.atomicUpdateText = async (path, fn) => {
                await update(path, fn);
                throw Error("Interrupted");
            };

            await assert.rejects(v.sync(), /Interrupted/);
            assert.equal(v.read("a.md"), "peer");

            v.edit("a.md", "base");
            v.fs.atomicUpdateText = update;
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

test("integrity checks compare live bytes, checkpoint and peer without modifying the vault", async (t) => {
    const v = await vault(
        t,
        { "both.bin": "base", "stable.md": "same", "local.md": "saved" },
        { ignorePatterns: ["private.*"] }
    );
    await v.client.start();
    v.edit("both.bin", "mine");
    v.edit("local.md", "newer");
    v.edit("private.txt", "private");
    v.edit(".vaultlink-write-" + randomUUID() + ".tmp", "staged");
    v.mkdir("folder");
    await v.put(await v.id("both.bin"), "both.bin", "peer");
    await v.put(randomUUID(), "folder", "blocked");
    const state = await v.persistence.load();
    const inventory = readdirSync(v.root);
    const head = await v.snapshot();

    const report = await v.client.checkIntegrity();
    const statuses = Object.fromEntries(
        report.files.map((row) => [row.path, row.status])
    );

    assert.deepEqual(statuses, {
        "both.bin": "conflict",
        "stable.md": "verified",
        "local.md": "pending",
        "private.txt": "excluded",
        folder: "pending"
    });
    assert.deepEqual(report.warnings, [{ code: "conflictingCopies" }]);
    assert.equal(
        report.files.find((row) => row.path === "both.bin").reason.code,
        "diverged"
    );
    assert.equal(report.serverHead, head.headEventId);
    assert.equal(report.checkpointHead, state.sync.headEventId);
    assert.deepEqual(await v.persistence.load(), state);
    assert.deepEqual(await v.snapshot(), head);
    assert.deepEqual(readdirSync(v.root), inventory);
    assert.equal(v.read("both.bin"), "mine");
});

test("integrity describes an uncertain upload without replaying it or querying its status", async (t) => {
    const v = await vault(t, { "note.bin": "before" });
    await v.client.start();
    v.edit("note.bin", "changed");
    v.dropNextReply = true;

    await assert.rejects(v.sync(), /Injected lost reply/u);
    const state = await v.persistence.load();
    const writes = v.writes.length;
    const queries = v.statusRequests.length;

    const report = await v.client.checkIntegrity();

    assert.equal(report.files[0].status, "awaitingConfirmation");
    assert.equal(v.writes.length, writes);
    assert.equal(v.statusRequests.length, queries);
    assert.deepEqual(await v.persistence.load(), state);
});

test("offline checks never verify cached bytes and report files that changed during inspection", async (t) => {
    const v = await vault(t, { "note.bin": "before", "stable.md": "saved" });
    await v.client.start();
    const read = v.fs.read.bind(v.fs);
    v.intercept = () => new Response("offline", { status: 503 });
    v.fs.read = async (name) => {
        const result = await read(name);

        if (name === "note.bin") {
            v.edit(name, "modified during the check");
        }

        return result;
    };

    const report = await v.client.checkIntegrity();

    assert.equal(report.serverHead, undefined);
    assert.deepEqual(report.warnings, [
        {
            code: "snapshotUnavailable",
            failure: {
                kind: "connectivity",
                action: "checkConnection",
                retry: "automatic",
                status: 503
            }
        }
    ]);
    assert.equal(report.files[0].status, "blocked");
    assert.equal(report.files[1].status, "unverified");
    assert.equal(v.read("note.bin"), "modified during the check");
});

test("replacements and deletions survive restart in the local recovery bin", async (t) => {
    const v = await vault(t, { "note.md": "original", "image.bin": "photo" });
    await v.client.start();
    await v.put(await v.id("note.md"), "note.md", "replacement");
    await v.put(await v.id("image.bin"), null);

    await v.sync();
    await v.restart();

    const entries = await v.client.recoveryEntries();
    assert.deepEqual(
        entries.map((entry) => [entry.reason, entry.path]).sort(),
        [
            ["delete", "image.bin"],
            ["replace", "note.md"]
        ]
    );
    assert.deepEqual(await v.paths(), ["note.md"]);

    for (const entry of entries) {
        const copy = await v.client.restoreRecoveryCopy(entry.id);

        assert.match(copy, /^recovered-/u);
        assert.equal(
            v.read(copy),
            entry.reason === "delete" ? "photo" : "original"
        );
    }

    assert.equal(v.read("note.md"), "replacement");
});

test("a failed recovery backup leaves the current file in place", async (t) => {
    const v = await vault(t, { "note.bin": "original" });
    await v.client.start();
    await v.put(await v.id("note.bin"), "note.bin", "replacement");
    const failure = t.mock.method(v.fs.recovery, "save", async () => {
        throw new Error("backup unavailable");
    });

    await assert.rejects(v.sync(), /backup unavailable/u);

    assert.equal(v.read("note.bin"), "original");
    failure.mock.restore();
    await v.restart();

    assert.equal(v.read("note.bin"), "replacement");
});

test("streaming recovery verifies large binaries before publishing a new copy", async (t) => {
    const original = "binary\0".repeat(20000);
    const v = await vault(t, { "note.bin": original });
    const disk = new StreamingFiles(v.root);
    v.fs.recovery = disk.recovery;
    const stage = t.mock.method(disk.streams, "stage");

    await v.client.start();
    await v.put(await v.id("note.bin"), "note.bin", "replacement");

    await v.sync();
    const [entry] = await v.client.recoveryEntries();
    const copy = await v.client.restoreRecoveryCopy(entry.id);

    assert.equal(stage.mock.callCount(), 1);
    assert.equal(v.read(copy), original);
    assert.equal(v.read("note.bin"), "replacement");

    v.edit(
        ".vault-link-sync/recovery/" + entry.id + ".data",
        "x".repeat(original.length)
    );

    await assert.rejects(v.client.restoreRecoveryCopy(entry.id), /damaged/u);

    assert.deepEqual(
        readdirSync(v.root).filter((name) => name.startsWith("recovered-")),
        [copy]
    );
    assert.equal(v.read("note.bin"), "replacement");
});

test("a torn recovery index is reported without hiding other archived files", async (t) => {
    const v = await vault(t, { "note.bin": "original" });
    await v.client.start();
    await v.put(await v.id("note.bin"), null);
    await v.sync();
    const damaged = ".vault-link-sync/recovery/" + randomUUID() + ".json";
    v.edit(damaged, '{"id":');

    const report = await v.client.checkIntegrity();
    const entries = await v.client.recoveryEntries();

    assert.deepEqual(report.warnings, [
        { code: "unreadableRecoveryEntry", path: damaged }
    ]);
    assert.equal(entries.length, 1);
    assert.equal(v.read(damaged), '{"id":');

    const restored = await v.client.restoreRecoveryCopy(entries[0].id);

    assert.equal(v.read(restored), "original");
});

test("integrity follows a native rename even when the file is edited at its new path", async (t) => {
    const v = await vault(t, { "original.bin": "before" });
    await v.client.start();
    v.move("original.bin", "renamed.bin");
    v.edit("renamed.bin", "latest");

    const pending = await v.client.checkIntegrity();

    assert.equal(pending.files.length, 1);
    assert.equal(pending.files[0].path, "renamed.bin");
    assert.equal(pending.files[0].serverPath, "original.bin");
    assert.deepEqual(pending.files[0].reason, { code: "localRename" });

    await v.put(await v.id("original.bin"), null);
    const conflict = await v.client.checkIntegrity();

    assert.equal(conflict.files.length, 1);
    assert.equal(conflict.files[0].status, "conflict");
    assert.equal(v.read("renamed.bin"), "latest");
});

test("integrity does not verify an inconsistent size for the same server version", async (t) => {
    const v = await vault(t, { "note.bin": "unchanged" });
    await v.client.start();
    const snapshot = await v.snapshot();
    snapshot.historyReset = false;
    snapshot.historyReset = false;
    snapshot.documents[0].contentSize++;
    v.intercept = (url) =>
        url.includes("/vault-snapshot") ? Response.json(snapshot) : undefined;

    const report = await v.client.checkIntegrity();

    assert.equal(report.files[0].status, "conflict");
    assert.equal(v.read("note.bin"), "unchanged");
});

test("retries verify and reuse a recovery copy before publishing a replacement", async (t) => {
    const v = await vault(t, { "a.bin": "original" });
    await v.client.start();
    await v.put(await v.id("a.bin"), "a.bin", "replacement");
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
    v.edit("other.md", "independent");

    await assert.rejects(v.sync(), /permissions/);
    await assert.rejects(v.restart(), /permissions/);

    assert.equal(v.read("a.bin"), "original");
    assert.deepEqual(await v.paths(), ["a.bin", "other.md"]);
    const entries = await v.client.recoveryEntries();
    assert.equal(entries.length, 1);
    assert.equal(
        v.read(".vault-link-sync/recovery/" + entries[0].id + ".data"),
        "original"
    );

    mock.mock.restore();
    await v.sync();

    assert.equal(v.read("a.bin"), "replacement");
    assert.deepEqual(await v.client.recoveryEntries(), entries);
});

test("a failed deletion archive protects dependent downloads and permits independent uploads", async (t) => {
    const v = await vault(t, { "note.md": "original" });
    await v.client.start();
    await v.put(await v.id("note.md"), null);
    await v.put(randomUUID(), "note.md", "new owner");
    const failure = t.mock.method(v.fs.recovery, "save", async () => {
        throw Object.assign(new Error("Out of space"), { code: "ENOSPC" });
    });
    v.edit("other.md", "independent");

    await assert.rejects(v.sync(), /storage/);

    assert.equal(v.read("note.md"), "original");
    assert.deepEqual(await v.paths(), ["note.md", "other.md"]);

    failure.mock.restore();
    await v.sync();

    assert.equal(v.read("note.md"), "new owner");
    assert.equal((await v.client.recoveryEntries()).length, 1);
});

test("a read-only destination defers its dependent move before archiving", async (t) => {
    const v = await vault(t, { "old.md": "original" });
    await v.client.start();
    const id = await v.id("old.md");
    await v.put(id, "moved.md", "replacement");
    await v.put(randomUUID(), "old.md", "new owner");
    v.edit("independent.md", "local edit");
    const denied = t.mock.method(v.fs, "checkWritable", async () => {
        throw Object.assign(new Error("Read-only"), { code: "EACCES" });
    });

    await assert.rejects(v.sync(), /permissions/);
    await assert.rejects(v.sync(), /permissions/);

    assert.equal(v.read("old.md"), "original");
    assert.equal(await v.fs.stat("moved.md"), undefined);
    assert.deepEqual(await v.client.recoveryEntries(), []);
    assert.ok((await v.paths()).includes("independent.md"));

    denied.mock.restore();
    await v.sync();

    assert.equal(v.read("old.md"), "new owner");
    assert.equal(v.read("moved.md"), "replacement");
    assert.equal(await v.id("moved.md"), id);
    assert.equal((await v.client.recoveryEntries()).length, 1);
});
