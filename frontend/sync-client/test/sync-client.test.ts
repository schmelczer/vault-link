import assert from "node:assert/strict";
import { test } from "node:test";
import { SUPPORTED_API_VERSION } from "../src/consts";
import { SyncClient } from "../src/sync-client";
import { MemoryDisk } from "./test-helpers";
import { awaitAll } from "../src/utils/await-all";

test("destroy cancels startup's stalled configuration request", async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    const response = Promise.withResolvers<Response>();

    const client = await SyncClient.create({
        fs: new MemoryDisk(),
        persistence: {
            load: async () => ({
                settings: { isSyncEnabled: true, remoteUri: "http://test" }
            }),
            save: async () => undefined
        },
        fetch: async (_, init) => {
            const signal = init?.signal;
            assert.ok(signal);

            entered.resolve(signal);

            return new Promise<Response>((resolve, reject) => {
                signal.addEventListener(
                    "abort",
                    () => {
                        reject(
                            new Error("Request aborted", {
                                cause: signal.reason
                            })
                        );
                    },
                    { once: true }
                );

                void response.promise.then(resolve, reject);
            });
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
                supportedApiVersion: SUPPORTED_API_VERSION,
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
        fs: new MemoryDisk(),
        persistence: {
            load: async () => ({
                settings: {
                    isSyncEnabled: true,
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

    const updating = client.setSetting("vaultName", "other");

    await saving.promise;

    const starting = client.start();
    const destroying = client.destroy();
    release.resolve(undefined);

    await awaitAll([updating, starting.catch(() => undefined), destroying]);

    await assert.rejects(client.start(), /destroyed/u);
});
