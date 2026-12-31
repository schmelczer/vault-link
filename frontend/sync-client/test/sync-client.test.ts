import { testId, testHash } from "./values";
import {
    parseStateTag,
    parseVaultUpdateId,
    parseRelativePath
} from "../src/domain";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
    SUPPORTED_API_VERSION,
    WEBSOCKET_RECEIVE_TIMEOUT_MS
} from "../src/consts";
import { SyncError } from "../src/errors/errors";
import { createEmptySyncState } from "../src/persistence/state";
import {
    DocumentSyncStatus,
    SyncAttemptStatus,
    SyncClient
} from "../src/sync-client";
import { memoryServer } from "./memory-server";
import {
    bytes,
    createClientFixture,
    MemoryDisk,
    MemoryPersistence,
    MemoryWebSocket,
    setSyncBase,
    vaultDoc
} from "./test-helpers";

for (const notified of [true, false]) {
    test(`restoring a version stops if the note is edited during the download (watcher notified: ${notified})`, async (context) => {
        const resumeScan = Promise.withResolvers<undefined>();
        const uploads: string[] = [];
        const { client, disk } = await createClientFixture(
            { "note.md": { id: "a", text: "saved" } },
            {
                getDocumentVersionContent: async () => {
                    await disk.userWrite("note.md", bytes("local"));
                    if (notified) {
                        client.syncLocallyUpdatedFiles(["note.md"]);
                    }

                    return bytes("original");
                },
                observePut: (id) => {
                    uploads.push(id);
                }
            },
            (state) => {
                state.headEventId = parseVaultUpdateId(2);
                state.stateTag = parseStateTag("2:h");
                setSyncBase(state, vaultDoc("a", "note.md", 2, "saved"));
            }
        );
        context.after(async () => {
            resumeScan.resolve(undefined);
            await client.destroy();
        });

        // An edit can leave both the file size and the cached fingerprint intact.
        const stat = disk.stat.bind(disk);
        context.mock.method(disk, "stat", async (path: string) => {
            const info = await stat(path);
            return info && { ...info, fingerprint: "unchanged" };
        });
        await client.start();

        disk.boundary = async (label): Promise<void> => {
            if (label === "read:list:") {
                await resumeScan.promise;
            }
        };

        const version = {
            ...vaultDoc("a", "note.md", 1, "original"),
            vaultUpdateId: parseVaultUpdateId(1),
            stateTag: parseStateTag("1:h")
        };

        await assert.rejects(client.restoreDocumentVersion(version, 2), {
            failure: {
                kind: "conflict",
                action: "syncBeforeRestore",
                retry: "manual"
            }
        });

        assert.deepEqual(uploads, []);

        resumeScan.resolve(undefined);
        await client.waitUntilFinished();

        assert.deepEqual(uploads, ["a"].map(testId));
        assert.deepEqual(disk.userFiles().get("note.md"), bytes("local"));
    });
}

test("a single path cannot be mistaken for a batch of characters", async (context) => {
    const client = await SyncClient.create({
        fs: new MemoryDisk(),
        persistence: new MemoryPersistence()
    });
    context.after(async () => client.destroy());

    assert.throws(() => {
        // @ts-expect-error JavaScript callers can pass a bare string.
        client.syncLocallyUpdatedFiles("note.md");
    }, TypeError);
});

test("server URLs are validated before changing settings, even while paused", async (context) => {
    const persistence = new MemoryPersistence();
    const client = await SyncClient.create({
        fs: new MemoryDisk(),
        persistence
    });
    context.after(async () => client.destroy());

    await client.start();
    await client.setSettings({ syncIntervalMs: 1000 });

    await assert.rejects(
        client.setSettings({ isSyncEnabled: true }),
        /server URL/u
    );
    assert.equal(client.settings.isSyncEnabled, false);

    for (const remoteUri of [
        "https://Host.test/prefix/",
        "http://[::1]:3000"
    ]) {
        await client.setSettings({ remoteUri });

        assert.equal(client.settings.remoteUri, remoteUri);
    }

    const previous = persistence.snapshot();

    for (const url of [
        "file:///bad",
        "http:///host",
        "https://u:p@host",
        "https://host?foo",
        "http://host#",
        "https://host\\path",
        "https://a\nb",
        "https://host:bad"
    ]) {
        await assert.rejects(
            client.setSettings({ remoteUri: url, token: "new" }),
            /server URL/u,
            url
        );
    }

    assert.deepEqual(persistence.snapshot(), previous);
    assert.deepEqual(client.settings, previous.settings);
});

test("an invalid server URL does not interrupt a live connection", async (context) => {
    const { client } = await createClientFixture({});
    context.after(async () => client.destroy());
    await client.start();
    const changed = context.mock.fn();
    client.onWebSocketStatusChanged.add(changed);

    await assert.rejects(client.setSettings({ remoteUri: "" }), /server URL/u);

    assert.equal(client.isWebSocketConnected, true);
    assert.equal(changed.mock.callCount(), 0);
});

test("invalid saved URLs prevent client creation even while paused", async (context) => {
    for (const settings of [
        { remoteUri: "https://host?token=secret", isSyncEnabled: true },
        { remoteUri: "file:///bad", isSyncEnabled: false },
        { remoteUri: "" },
        { isSyncEnabled: true }
    ]) {
        const persistence = new MemoryPersistence({ settings });
        const save = context.mock.method(persistence, "save");

        await assert.rejects(
            SyncClient.create({ fs: new MemoryDisk(), persistence }),
            /server URL/u
        );

        assert.equal(save.mock.callCount(), 0);
    }
});

test("local preferences survive a reload before a server is configured", async (context) => {
    const persistence = new MemoryPersistence();
    const client = await SyncClient.create({
        fs: new MemoryDisk(),
        persistence
    });

    await client.setSettings({ syncIntervalMs: 1000 });
    await client.destroy();

    assert.equal(persistence.snapshot().settings?.remoteUri, undefined);

    const transport = context.mock.fn(async () => new Response());
    const reopened = await SyncClient.create({
        fs: new MemoryDisk(),
        persistence,
        transport
    });
    context.after(async () => reopened.destroy());

    const result = await reopened.checkConnection();

    assert.equal(reopened.settings.syncIntervalMs, 1000);
    assert.equal(result.isSuccessful, false);
    assert.equal(result.error.action, "checkSettings");
    assert.equal(transport.mock.callCount(), 0);
});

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
        transport: async (_, { signal }) => {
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

        await Promise.all([starting, destroying]);
    } finally {
        response.resolve(
            Response.json({
                cursorHeartbeatMs: 15_000,
                supportedApiVersion: SUPPORTED_API_VERSION,
                isAuthenticated: true,
                mergeableFileExtensions: []
            })
        );

        await Promise.all([starting, destroying]);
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
        transport: async () => {
            assert.fail("a destroyed client must not start network requests");
        }
    });

    const updating = client.setSettings({ vaultName: "other" });

    await saving.promise;

    const starting = client.start();
    const destroying = client.destroy();
    release.resolve(undefined);

    await Promise.all([updating, starting.catch(() => undefined), destroying]);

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
            await client.setSettings({ isSyncEnabled: false });
        }

        stall = true;
        const syncing =
            action === "start"
                ? client.start()
                : action === "reset"
                  ? client.reset()
                  : client.setSettings({ isSyncEnabled: true });
        const signal = await entered.promise;
        const disabling = client.setSettings({ isSyncEnabled: false });
        await setImmediate();

        assert.equal(signal.aborted, true);

        await Promise.all([syncing, disabling]);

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

    await client.setSettings({ maxFileSizeMB: 3 });
    await client.setSettings({ ignorePatterns: ["private/**"] });
    await client.setSettings({ ignorePatterns: ["private/**"] });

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

test("a reconnect refreshes the server policy even without an HTTP failure", async (context) => {
    let configs = 0;
    const { client } = await createClientFixture(
        {},
        {
            getConfig: async () => {
                configs++;
                return undefined;
            }
        }
    );
    context.after(async () => client.destroy());
    await client.start();

    client.onWebSocketStatusChanged.trigger(false);
    client.onWebSocketStatusChanged.trigger(true);
    await client.waitUntilFinished();

    assert.equal(configs, 2);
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

    await client.setSettings({ syncIntervalMs: 100 });
    await client.setSettings({ syncIntervalMs: 200 });
    context.mock.timers.tick(100);
    await client.waitUntilFinished();

    assert.equal(snapshots, 1);

    context.mock.timers.tick(100);
    await client.waitUntilFinished();

    assert.equal(snapshots, 2);

    await client.setSettings({ syncIntervalMs: undefined });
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
    assert.equal(result.error.action, "checkConnection");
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
    await client.setSettings({ requestTimeoutMs: 6000 });

    assert.equal(signal.aborted, false);

    const filtering = client.setSettings({ ignorePatterns: ["private.md"] });
    await setImmediate();

    assert.equal(signal.aborted, true);

    await Promise.all([starting, filtering]);

    assert.equal(snapshots, 2);
    assert.equal(configs, 1);
});

test("fixture documents have independent IDs for shared stems and nested paths", async (context) => {
    const { client, persistence } = await createClientFixture({
        "note.md": "one",
        "note.txt": "two",
        "private/note.md": "three"
    });
    context.after(async () => client.destroy());

    const initial = persistence.snapshot().sync;
    assert.equal(Object.keys(initial?.docs ?? {}).length, 3);

    await client.start();

    const remote = persistence.snapshot().sync?.remoteDocs ?? {};
    assert.deepEqual(
        Object.values(remote)
            .map((doc) => doc.path)
            .sort(),
        ["note.md", "note.txt", "private/note.md"]
    );
});

test("a blocked parent keeps its documents out of the up-to-date state until a fresh scan", async (context) => {
    const path = "private/note.md";
    const { client, disk } = await createClientFixture(
        { [path]: { id: "note", text: "text" } },
        {},
        (state) => {
            const note = state.docs[testId("note")];
            assert.ok(note);
            note.localId = "local";
        }
    );
    context.after(async () => client.destroy());
    const files = [{ id: "local", path, revision: "changed" }];

    await client.start();

    assert.equal(
        client.getDocumentSyncingStatus(path),
        DocumentSyncStatus.UP_TO_DATE
    );

    context.mock.method(
        disk,
        "listFilesRecursively",
        async () => ({
            files: [],
            blocked: ["PRIVATE"]
        }),
        { times: 1 }
    );

    client.requestSync();
    await client.waitUntilFinished();

    assert.equal(
        client.getDocumentSyncingStatus(path),
        DocumentSyncStatus.EXCLUDED
    );
    assert.deepEqual(client.getPendingTransfers(files, path), {
        uploads: [],
        downloads: []
    });

    client.requestSync();
    await client.waitUntilFinished();

    assert.equal(
        client.getDocumentSyncingStatus(path),
        DocumentSyncStatus.UP_TO_DATE
    );
    assert.deepEqual(client.getPendingTransfers(files).uploads, [path]);
});

test("pending transfers skip ignored drafts and new files until the rules change", async (context) => {
    const { client, disk } = await createClientFixture({});
    context.after(async () => client.destroy());
    const path = "private/draft.md";
    const files = [{ id: "new", path, revision: "1" }];
    await disk.userWrite(path, bytes("private"));
    await client.setSettings({ ignorePatterns: ["private/**"] });

    assert.deepEqual(client.getPendingTransfers(files, path).uploads, []);

    await client.start();

    assert.equal(client.documentCount, 0);
    assert.deepEqual(
        client.getPendingTransfers(files, "private/new.md").uploads,
        []
    );

    await client.setSettings({ ignorePatterns: [] });

    assert.equal(client.documentCount, 1);
    assert.deepEqual(client.getPendingTransfers([], path).uploads, [path]);
});

test("pending transfers respect blocked parents and oversized files without document IDs", async (context) => {
    const { client, disk } = await createClientFixture({});
    context.after(async () => client.destroy());
    await client.setSettings({ maxFileSizeMB: 0 });
    await disk.userWrite("large.bin", bytes("large"));
    const files = [
        { id: "blocked", path: "private/file", revision: "1" },
        { id: "large", path: "large.bin", revision: "1" },
        { id: "empty", path: "empty", revision: "1", size: 0 },
        { id: "new", path: "new", revision: "1", size: 1 }
    ];
    context.mock.method(disk, "listFilesRecursively", async () => ({
        files: [{ path: "large.bin" }],
        blocked: ["PRIVATE"]
    }));

    await client.start();

    assert.deepEqual(
        client.getPendingTransfers(files, "private/draft").uploads,
        ["empty"]
    );
});

test("a local edit stays pending from the live revision through the scan and upload receipt", async (context) => {
    const { client, disk } = await createClientFixture({ "note.md": "old" });
    context.after(async () => client.destroy());
    const stat = disk.stat.bind(disk);
    context.mock.method(disk, "stat", async (path: string) => {
        const info = await stat(path);
        return info && { ...info, localId: "local" };
    });

    await client.start();

    await disk.userWrite("note.md", bytes("new"));
    const revision = (await disk.stat("note.md"))?.fingerprint;
    assert.ok(revision !== undefined);

    const files = [{ id: "local", path: "note.md", revision }];
    const uploads = (): string[] => client.getPendingTransfers(files).uploads;
    const observed = [uploads()];
    client.onSyncStateChanged.add(() => observed.push(uploads()));

    client.requestSync();
    await client.waitUntilFinished();

    assert.deepEqual(observed, [["note.md"], ["note.md"], ["note.md"], []]);
    assert.deepEqual(client.getPendingTransfers(files, "note.md").uploads, [
        "note.md"
    ]);
});

test("pending transfers compare local revisions and server versions without reloading metadata", async (context) => {
    const { client, persistence } = await createClientFixture(
        {},
        {},
        (state) => {
            state.docs[testId("a")] = {
                localId: "local",
                path: parseRelativePath("a.md"),
                basePath: parseRelativePath("a.md"),
                fingerprint: "1",
                observedHash: testHash("hash"),
                baseVersion: parseVaultUpdateId(1)
            };
            state.remoteDocs[testId("a")] = vaultDoc("a", "a.md", 2, "remote");
            state.remoteDocs[testId("b")] = vaultDoc("b", "b.md", 3, "new");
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

test("a broken WebSocket stops startup even with periodic sync configured", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const disk = new MemoryDisk();
    const list = context.mock.method(disk, "listFilesRecursively");
    const transport = context.mock.fn(
        memoryServer(createEmptySyncState("test"))
    );
    let attempts = 0;

    const UnavailableSocket = new Proxy(MemoryWebSocket, {
        construct(): never {
            attempts++;
            throw new Error("Offline");
        }
    });

    const client = await SyncClient.create({
        fs: disk,
        persistence: new MemoryPersistence({
            settings: {
                remoteUri: "http://test",
                isSyncEnabled: true,
                syncIntervalMs: 500
            }
        }),
        webSocket: UnavailableSocket,
        transport
    });
    context.after(async () => client.destroy());

    await assert.rejects(client.start(), SyncError);
    context.mock.timers.tick(60 * 60_000);

    await assert.rejects(client.waitUntilFinished(), /WebSocket.*Offline/u);
    assert.equal(client.syncAttemptStatus, SyncAttemptStatus.FAILED);
    assert.deepEqual(client.lastFailure, {
        kind: "connectivity",
        action: "checkWebSocket",
        retry: "manual"
    });
    assert.equal(attempts, 1);
    assert.equal(transport.mock.callCount(), 1);
    assert.equal(list.mock.callCount(), 0);
});

test("sync waits for a server reply and fails if the socket stays silent", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const snapshots = context.mock.fn(async () => undefined);
    const { client, disk } = await createClientFixture(
        {},
        {
            getVaultSnapshot: snapshots
        }
    );
    context.after(async () => client.destroy());
    const list = context.mock.method(disk, "listFilesRecursively");
    const send = context.mock.method(
        MemoryWebSocket.prototype,
        "send",
        () => undefined
    );

    const starting = client.start();
    await setImmediate();

    assert.equal(send.mock.callCount(), 1);
    assert.equal(client.syncAttemptStatus, SyncAttemptStatus.SYNCING);
    assert.equal(snapshots.mock.callCount(), 0);
    assert.equal(list.mock.callCount(), 0);

    context.mock.timers.tick(WEBSOCKET_RECEIVE_TIMEOUT_MS);
    await assert.rejects(starting, /WebSocket receive deadline expired/u);
    context.mock.timers.tick(60_000);

    assert.equal(client.syncAttemptStatus, SyncAttemptStatus.FAILED);
    assert.equal(snapshots.mock.callCount(), 0);
    assert.equal(list.mock.callCount(), 0);

    send.mock.restore();
    await client.reset();

    assert.equal(client.isWebSocketConnected, true);
    assert.equal(snapshots.mock.callCount(), 1);
});

test("disabling sync cancels a pending handshake without starting a scan", async (context) => {
    const { client, disk } = await createClientFixture({});
    context.after(async () => client.destroy());
    const list = context.mock.method(disk, "listFilesRecursively");
    const sent = Promise.withResolvers<undefined>();
    context.mock.method(MemoryWebSocket.prototype, "send", () => {
        sent.resolve(undefined);
    });

    const starting = client.start();
    await sent.promise;
    await client.setSettings({ isSyncEnabled: false });
    await starting;

    assert.equal(client.syncAttemptStatus, SyncAttemptStatus.IDLE);
    assert.equal(client.isWebSocketConnected, false);
    assert.equal(list.mock.callCount(), 0);
});

test("losing an established socket does not turn on minute polling", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const snapshots = context.mock.fn(async () => undefined);
    const { client } = await createClientFixture(
        {},
        {
            getVaultSnapshot: snapshots
        }
    );
    context.after(async () => client.destroy());
    await client.setSettings({ webSocketRetryIntervalMs: 90_000 });
    await client.start();

    context.mock.timers.tick(WEBSOCKET_RECEIVE_TIMEOUT_MS);
    context.mock.timers.tick(60_000);
    await client.waitUntilFinished();

    assert.equal(client.isWebSocketConnected, false);
    assert.equal(snapshots.mock.callCount(), 1);

    context.mock.timers.tick(30_000);
    await setImmediate();
    await client.waitUntilFinished();

    assert.equal(client.isWebSocketConnected, true);
    assert.equal(snapshots.mock.callCount(), 2);
});
