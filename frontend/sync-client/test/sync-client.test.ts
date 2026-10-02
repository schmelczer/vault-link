/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- No filesystem operation is reached before initialization. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SyncClient } from "../src/sync-client";
import type { FileSystemOperations } from "../src/file-operations/filesystem-operations";
import { awaitAll } from "../src/utils/await-all";

test("destroy cancels startup's stalled configuration request", async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    const response = Promise.withResolvers<Response>();
    const client = await SyncClient.create({
        fs: {} as FileSystemOperations,
        persistence: {
            load: async () => ({
                settings: { isSyncEnabled: true, remoteUri: "http://test" }
            }),
            save: async () => undefined
        },
        fetch: async (_, init) => {
            assert.ok(init?.signal);
            entered.resolve(init.signal);
            return response.promise;
        }
    });
    const starting = client.start();
    const signal = await entered.promise;
    const destroying = client.destroy();
    try {
        assert.equal(signal.aborted, true);
        await awaitAll([starting, destroying]);
    } finally {
        response.resolve(
            Response.json({
                supportedApiVersion: 4,
                isAuthenticated: true,
                mergeableFileExtensions: []
            })
        );
        await awaitAll([starting, destroying]);
    }
});

test("destroy during startup metadata work cannot restart the client", async () => {
    const saving = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const client = await SyncClient.create({
        fs: {} as FileSystemOperations,
        persistence: {
            load: async () => ({
                settings: {
                    isSyncEnabled: true,
                    enableTelemetry: false,
                    remoteUri: "http://test"
                }
            }),
            save: async () => {
                saving.resolve(undefined);
                await release.promise;
            }
        },
        fetch: async () => {
            assert.fail("a destroyed client must not start network requests");
        }
    });

    const notification = client.syncLocallyCreatedFile("note.md");
    await saving.promise;
    const starting = client.start();
    // Let start acquire the lifecycle lock and begin draining notification saves.
    await Promise.resolve();
    const destroying = client.destroy();
    release.resolve(undefined);
    await awaitAll([notification, starting, destroying]);

    await assert.rejects(client.start(), /destroyed/u);
});
