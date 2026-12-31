import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SyncSettings } from "sync-client";
import { readCheckpoint } from "./checkpoint.ts";

// Probe copies of an interrupted upload. API v8 remote rows predate
// contentHash. Neither a rejected checkpoint nor an incompatible server
// may consume a pending operation.
export async function checkCompatibility(
    metadata: string,
    settings: SyncSettings
) {
    const {
        SyncClient,
        SqlitePersistence,
        NodeFileSystemOperations
    }: typeof import("../sync-client/replay") = createRequire(import.meta.url)(
        "../sync-client/dist/replay.cjs"
    );
    const original = await readCheckpoint(metadata);
    const sync = original.sync;
    assert(
        sync &&
            Object.keys(sync.remoteDocs).length &&
            Object.keys(sync.inFlight ?? {}).length,
        "upgrade probe requires a populated checkpoint with a pending upload"
    );

    for (const legacy of [true, false]) {
        const copy: typeof sync = structuredClone(sync);

        if (legacy) {
            for (const remote of Object.values(copy.remoteDocs)) {
                Reflect.deleteProperty(remote, "contentHash");
            }
        }

        const root = await mkdtemp(join(tmpdir(), "vault-upgrade-"));
        const disk = new NodeFileSystemOperations(root);
        const persistence = SqlitePersistence.open(join(root, "state.sqlite"), {
            settings,
            verifyRoot: disk.verifyRoot
        });

        try {
            await persistence.save({ settings, sync: copy });

            // Compare the durable files directly. Loading a legacy copy already
            // runs validation and would fail before the create() assertion.
            const before = await snapshot(root);
            const requests: string[] = [];
            const create = () =>
                SyncClient.create({
                    fs: disk,
                    persistence,
                    transport: async (url, options) => {
                        assert(!options.body);
                        requests.push(new URL(url).pathname);

                        return Response.json({
                            serverVersion: "previous",
                            supportedApiVersion: 9,
                            isAuthenticated: true,
                            mergeableFileExtensions: ["md"],
                            cursorHeartbeatMs: 5000
                        });
                    }
                });

            if (legacy) {
                await assert.rejects(create, /content hash/u);
                assert.deepEqual(requests, []);
            } else {
                const client = await create();

                try {
                    await assert.rejects(
                        client.start(),
                        /Unsupported API version/u
                    );
                    assert.deepEqual(requests, ["/vaults/test/config"]);
                } finally {
                    await client.destroy();
                }
            }

            assert.deepEqual(
                await snapshot(root),
                before,
                "version mismatch altered checkpoint"
            );
        } finally {
            persistence.close();
            await rm(root, { recursive: true, force: true });
        }
    }

    assert.deepEqual(
        await readCheckpoint(metadata),
        original,
        "upgrade changed live checkpoint"
    );
}

async function snapshot(root: string) {
    const files = (await readdir(root)).sort();

    return Promise.all(
        files.map(async (file) => [file, await readFile(join(root, file))])
    );
}
