import { test } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import {
    vault,
    full,
    SyncClient,
    ClientPersistence,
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
    const file = join(scratch, "invalid-settings.json");
    const persistence = new ClientPersistence(file);
    await persistence.save({
        settings: {
            remoteUri: "",
            isSyncEnabled: false,
            ignorePatterns: ["private"]
        }
    });

    await assert.rejects(
        SyncClient.create({
            fs: new NodeFileSystemOperations(scratch),
            persistence,
            webSocket: PassiveSocket
        }),
        /HTTP or HTTPS server URL/u
    );
});

test("an ignored file should not appear to be transferring forever", async (t) => {
    const v = await vault(
        t,
        { "private.md": "local" },
        {
            ignorePatterns: ["private.md"]
        }
    );

    await v.client.start();

    assert.equal(v.client.syncAttemptStatus, "idle");
    assert.notEqual(v.client.getDocumentSyncingStatus("private.md"), "SYNCING");
});

test("a rejected ignore rule must not leave the saved settings inconsistent with the live policy", async (t) => {
    const v = await vault(t);
    await v.client.start();
    const rules = ["private/**", "x".repeat(65537)];

    await v.client.setSettings({ ignorePatterns: ["private/**"] });
    await assert.rejects(
        v.client.setSettings({ ignorePatterns: rules }),
        /pattern is too long/
    );
    await v.client.waitUntilFinished();

    v.mkdir("private");
    v.edit("private/a.md", "sample");
    await v.sync();

    const stored = await v.persistence.load();
    assert.deepEqual(stored.settings.ignorePatterns, ["private/**"]);
    assert.deepEqual(await v.paths(), []);
    await v.restart();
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
