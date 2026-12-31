import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MetadataPersistenceProvider, SyncSettings } from "sync-client";
import type { VaultState } from "../local-client-cli/src/vault-state.ts";
import { readCheckpoint } from "./checkpoint.ts";

// Probe copies of an interrupted upload. API v8 remote rows predate
// contentHash. CLI refreshes that table and Node rejects the old format.
// Neither migration nor server rejection may consume a pending operation.
export async function checkCompatibility(
    metadata: string,
    settings: SyncSettings,
    cli?: typeof VaultState
) {
    const require = createRequire(import.meta.url);
    const { SyncClient }: typeof import("sync-client") = require("sync-client");
    const {
        NodeFileSystemOperations,
        ClientPersistence
    }: typeof import("sync-client/node") = require("sync-client/node");
    const original = await readCheckpoint(metadata, !!cli);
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
        let close: (() => void) | undefined;

        try {
            const disk = new NodeFileSystemOperations(root);
            let persistence: MetadataPersistenceProvider;

            if (cli) {
                const state = cli.open(root, settings, disk.verifyRoot);
                persistence = state;
                close = () => state.close();
            } else {
                persistence = new ClientPersistence(
                    join(root, "metadata.json")
                );
            }

            await persistence.save({ settings, sync: copy });
            const before = JSON.stringify(await persistence.load());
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
                            supportedApiVersion: 8,
                            isAuthenticated: true,
                            mergeableFileExtensions: ["md"],
                            cursorHeartbeatMs: 5000
                        });
                    }
                });

            if (legacy && cli) {
                const { sync: migrated } = (await persistence.load()) ?? {};

                assert(migrated);
                assert.deepEqual(Object.keys(migrated.remoteDocs), []);
                assert.equal(
                    migrated?.pendingStateTag,
                    copy.pendingStateTag ?? copy.stateTag
                );
                assert.deepEqual(
                    JSON.stringify(migrated?.inFlight),
                    JSON.stringify(copy.inFlight)
                );
            } else if (legacy) {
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

            assert.equal(
                JSON.stringify(await persistence.load()),
                before,
                "version mismatch altered checkpoint"
            );
        } finally {
            close?.();
            await rm(root, { recursive: true, force: true });
        }
    }

    assert.deepEqual(
        await readCheckpoint(metadata, !!cli),
        original,
        "upgrade changed live checkpoint"
    );
}
