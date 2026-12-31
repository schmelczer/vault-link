import { test } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import {
    vault,
    full,
    SyncClient,
    SqlitePersistence,
    NodeFileSystemOperations,
    scratch,
    PassiveSocket
} from "./fixtures.mjs";

test("an abandoned create should not require a status lookup on every unchanged pass", async (t) => {
    const v = await vault(t, { "a.md": "original" });
    v.beforePut = async () => {
        throw Error("Never sent");
    };

    await assert.rejects(v.client.start(), /Never sent/);
    v.beforePut = undefined;
    unlinkSync(join(v.root, "a.md"));

    let lookups = 0;
    v.intercept = (url) => {
        if (url.includes("/upload-status")) lookups++;
    };

    for (let i = 0; i < 4; i++) await v.sync();

    assert.equal(lookups, 1);
});

test("a failed re-download should not also appear as an upload", async (t) => {
    const v = await vault(t, { "a.md": "base" });
    const list = v.fs.listFilesRecursively.bind(v.fs);
    v.fs.listFilesRecursively = async (options) => {
        const listing = await list(options);

        for (const { stat } of listing.files) stat.localId = "A";

        return listing;
    };
    await v.client.start();

    unlinkSync(join(v.root, "a.md"));
    await v.put(await v.id("a.md"), "a.md", "new content");
    v.probes.write = () => {
        throw full();
    };

    await assert.rejects(v.sync(), /Insufficient storage/);

    assert.deepEqual(v.client.getPendingTransfers([]), {
        uploads: [],
        downloads: ["a.md"]
    });
});

test("restart syncs a large deletion while preserving a concurrent remote edit", async (t) => {
    const names = Array.from({ length: 21 }, (_, i) => i + ".md");
    const v = await vault(t, Object.fromEntries(names.map((p) => [p, p])));
    await v.client.start();

    for (const path of names) {
        unlinkSync(join(v.root, path));
    }

    await v.put(await v.id("1.md"), "1.md", "peer edit");

    await v.restart();

    assert.deepEqual(await v.paths(), ["1.md"]);
    assert.equal(v.read("1.md"), "peer edit");
});

test("an explicit empty URL is invalid even when sync is disabled", async () => {
    await assert.rejects(
        SyncClient.create({
            fs: new NodeFileSystemOperations(scratch),
            persistence: {
                load: async () => ({
                    settings: { remoteUri: "", isSyncEnabled: false }
                })
            },
            webSocket: PassiveSocket
        }),
        /HTTP or HTTPS server URL/u
    );
});

test("a large hidden file syncs in both directions across restart", async (t) => {
    const path = ".draft.tmp";
    const local = "local".repeat(512 * 1024);
    const remote = "peer".repeat(768 * 1024);
    const v = await vault(t, { [path]: local });

    await v.client.start();

    const { documents } = await v.snapshot();
    assert.equal(documents.length, 1);
    assert.equal(documents[0].path, path);
    assert.equal(documents[0].contentSize, local.length);

    await v.put(documents[0].documentId, path, remote);
    await v.restart();

    assert.equal(v.read(path), remote);
    assert.equal(v.client.getDocumentSyncingStatus(path), "UP_TO_DATE");
    assert.deepEqual(v.writes, [path]);
});

for (const [operation, point, destination, bytes] of [
    ["replacement", "validated-replace:a.md", "a.md", "peer"],
    ["deletion", "validated-unlink:a.md", null, undefined],
    ["rename", "validated-move:a.md->b.md", "b.md", undefined]
]) {
    test(
        "a local save just before native " + operation + " must survive",
        async (t) => {
            const v = await vault(t, { "a.md": "initial" });
            await v.client.start();
            await v.put(await v.id("a.md"), destination, bytes);

            let saved = false;
            v.probes.checkpoint = (label) => {
                if (label === "native:" + point && !saved) {
                    v.edit("a.md", "late local save");
                    saved = true;
                }
            };

            await v.sync();
            delete v.probes.checkpoint;
            await v.restart();

            if (!saved)
                throw Error(
                    "This build did not reach the native test probe " + point
                );

            const listing = await v.fs.listFilesRecursively();
            const contents = listing.files.map(({ path }) => v.read(path));
            assert.ok(
                contents.includes("late local save"),
                "Remaining local contents = " + JSON.stringify(contents)
            );
        }
    );
}

test("an invalid timeout must not be saved", async (t) => {
    const v = await vault(t);
    await v.client.start();

    await assert.rejects(
        v.client.setSettings({ requestTimeoutMs: -1 }),
        /interval/u
    );
    await v.restart();

    assert.ok(v.client.settings.requestTimeoutMs >= 0);
});

test("the first configuration should reject an invalid vault name before saving", async (t) => {
    const v = await vault(t, {}, { isSyncEnabled: false });
    await v.client.start();

    await assert.rejects(
        v.client.setSettings({ vaultName: "a/b", isSyncEnabled: true }),
        /valid vault name/u
    );

    assert.notEqual(v.client.settings.vaultName, "a/b");
});

test("the private SQLite checkpoint stays out of the vault listing after restart", async (t) => {
    const v = await vault(t, { "note.md": "hello" });
    const directory = join(v.root, ".vault-link-sync");

    await v.fs.createDirectory(".vault-link-sync");

    for (let attempt = 0; attempt < 2; attempt++) {
        const persistence = SqlitePersistence.open(
            join(directory, "state.sqlite"),
            {
                settings: v.client.settings,
                verifyRoot: v.fs.verifyRoot
            }
        );
        const client = await SyncClient.create({
            fs: v.fs,
            persistence,
            webSocket: PassiveSocket
        });

        try {
            await client.start();
            await client.setSettings({ requestTimeoutMs: 5000 });

            assert.deepEqual(await v.paths(), ["note.md"]);
        } finally {
            await client.destroy();
            persistence.close();
        }
    }
});
