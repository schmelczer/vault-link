import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { SUPPORTED_API_VERSION } from "../src/consts";
import { SyncClient } from "../src/sync-client";
import { createClientFixture, MemoryDisk, vaultDoc } from "./test-helpers";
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

async function untilAborted(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
        signal.addEventListener(
            "abort",
            () => {
                reject(new Error("Aborted", { cause: signal.reason }));
            },
            { once: true }
        );
    });
}

for (const action of ["start", "reset", "enable"]) {
    test(`disabling sync cancels a stalled ${action} without waiting for its timeout`, async (context) => {
        const entered = Promise.withResolvers<AbortSignal>();
        let stall = false;

        const { client } = await createClientFixture(
            {},
            {
                getConfig: async (signal) => {
                    if (!stall) {
                        return undefined;
                    }

                    entered.resolve(signal);

                    return untilAborted(signal);
                }
            }
        );
        context.after(async () => client.destroy());

        if (action !== "start") {
            await client.start();
        }

        if (action === "enable") {
            await client.setSetting("isSyncEnabled", false);
        }

        stall = true;
        const syncing =
            action === "start"
                ? client.start()
                : action === "reset"
                  ? client.reset()
                  : client.setSetting("isSyncEnabled", true);
        const signal = await entered.promise;
        const disabling = client.setSetting("isSyncEnabled", false);
        await setImmediate();

        assert.equal(signal.aborted, true);

        await awaitAll([syncing, disabling]);

        assert.equal(client.settings.isSyncEnabled, false);
    });
}

test("local settings only rescan for eligibility changes and preserve the connection", async (context) => {
    let configs = 0;
    let snapshots = 0;
    let disconnects = 0;

    const { client } = await createClientFixture(
        {},
        {
            getConfig: async () => {
                configs++;
                return undefined;
            },
            getVaultSnapshot: async () => {
                snapshots++;
                return undefined;
            }
        }
    );
    context.after(async () => client.destroy());

    client.onWebSocketStatusChanged.add((connected) => {
        if (!connected) {
            disconnects++;
        }
    });

    await client.start();
    await client.setSettings({
        syncIntervalMs: 120_000,
        networkRetryIntervalMs: 500,
        webSocketRetryIntervalMs: 250,
        requestTimeoutMs: 3000
    });

    assert.equal(snapshots, 1);

    await client.setSetting("maxFileSizeMB", 3);
    await client.setSetting("ignorePatterns", ["private/**"]);
    await client.setSetting("ignorePatterns", ["private/**"]);

    assert.equal(snapshots, 3);
    assert.equal(configs, 1);
    assert.equal(disconnects, 0);

    await client.setSettings({ token: "new" }, { waitForSync: false });
    const applied = await client.checkConnection({ useSession: true });

    assert.equal(applied.isSuccessful, true);
    assert.equal(configs, 2);
    assert.equal(disconnects, 1);

    const retested = await client.checkConnection();

    assert.equal(retested.isSuccessful, true);
    assert.equal(configs, 3);
});

test("changing the polling interval replaces the existing timer", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    let snapshots = 0;

    const { client } = await createClientFixture(
        {},
        {
            getVaultSnapshot: async () => {
                snapshots++;
                return undefined;
            }
        }
    );
    context.after(async () => client.destroy());
    await client.start();

    await client.setSetting("syncIntervalMs", 100);
    await client.setSetting("syncIntervalMs", 200);
    context.mock.timers.tick(100);
    await client.waitUntilFinished();

    assert.equal(snapshots, 1);

    context.mock.timers.tick(100);
    await client.waitUntilFinished();

    assert.equal(snapshots, 2);

    await client.setSetting("syncIntervalMs", undefined);
    context.mock.timers.tick(500);
    await client.waitUntilFinished();

    assert.equal(snapshots, 2);
});

test("applying credentials reports an immediate network failure only once", async (context) => {
    let requests = 0;
    const { client } = await createClientFixture(
        {},
        {
            getConfig: async () => {
                if (++requests > 1) {
                    throw new Error("offline");
                }

                return undefined;
            }
        }
    );
    context.after(async () => client.destroy());
    await client.start();

    await client.setSettings({ token: "updated" }, { waitForSync: false });
    await assert.rejects(client.waitUntilFinished(), /offline/u);
    const result = await client.checkConnection({ useSession: true });

    assert.equal(result.isSuccessful, false);
    assert.match(result.serverMessage, /offline/u);
    assert.equal(requests, 2);
});

test("a stalled pass can be replaced under new file rules without reconnecting", async (context) => {
    const entered = Promise.withResolvers<AbortSignal>();
    let snapshots = 0;
    let configs = 0;

    const { client } = await createClientFixture(
        { "private.md": "local" },
        {
            getConfig: async () => {
                configs++;
                return undefined;
            },
            getVaultSnapshot: async (_, __, signal) => {
                if (++snapshots === 1) {
                    entered.resolve(signal);
                    return untilAborted(signal);
                }

                return undefined;
            },
            putDocument: async () =>
                assert.fail("ignored files must remain local")
        }
    );
    context.after(async () => client.destroy());

    const starting = client.start();
    const signal = await entered.promise;
    await client.setSetting("requestTimeoutMs", 6000);

    assert.equal(signal.aborted, false);

    const filtering = client.setSetting("ignorePatterns", ["private.md"]);
    await setImmediate();

    assert.equal(signal.aborted, true);

    await awaitAll([starting, filtering]);

    assert.equal(snapshots, 2);
    assert.equal(configs, 1);
});

test("pending transfers compare local revisions and server versions without reloading metadata", async (context) => {
    const { client, persistence } = await createClientFixture(
        {},
        {},
        (state) => {
            state.docs.a = {
                localId: "local",
                path: "a.md",
                basePath: "a.md",
                fingerprint: "1",
                baseVersion: 1
            };
            state.remoteDocs.a = vaultDoc("a", "a.md", 2, "remote");
            state.remoteDocs.b = vaultDoc("b", "b.md", 3, "new");
        }
    );
    context.after(async () => client.destroy());
    const load = context.mock.method(persistence, "load");

    const transfers = client.getPendingTransfers(
        [
            { id: "local", path: "renamed.md", revision: "2" },
            { id: "new", path: "new.md", revision: "1" }
        ],
        "draft.md"
    );

    assert.deepEqual(transfers, {
        uploads: ["draft.md", "renamed.md", "new.md"],
        downloads: ["a.md", "b.md"]
    });
    assert.equal(load.mock.callCount(), 0);
});
