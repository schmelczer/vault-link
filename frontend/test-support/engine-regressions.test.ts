import { SyncEventType } from "../sync-client/src/services/protocol-types";
import assert from "node:assert/strict";
import {
    PermanentSyncError,
    ServerHistoryChangedError
} from "../sync-client/src/errors/errors";
import { test } from "node:test";
import {
    ClientStore,
    createEmptySyncState,
    type StoredClient
} from "../sync-client/src/persistence/store";
import { applyFilePlan } from "../sync-client/src/file-operations/file-apply";
import { localFileManifestEntries } from "../sync-client/src/sync-operations/manifest";
import {
    LocalEventType,
    LocalScanner
} from "../sync-client/src/sync-operations/local-scan";
import { SyncClient } from "../sync-client/src/sync-client";
import { toHashedSnapshot } from "../sync-client/src/snapshot";
import { allocatePortablePath } from "../sync-client/src/utils/portable-path";
import { SUPPORTED_API_VERSION } from "../sync-client/src/consts";
import { MemoryDisk, MemoryPersistence } from "./storage";
import { bytes, head, fixture } from "./sync-fixture";

async function runOneSync(f: Awaited<ReturnType<typeof fixture>>) {
    f.loop.start();
    try {
        await f.loop.waitUntilFinished();
    } finally {
        await f.loop.stop();
    }
}

test("offline content notifications need no saves and restart uploads the current bytes", async () => {
    const disk = new MemoryDisk();
    await disk.userWrite("a.md", bytes("original"));
    const initial = createEmptySyncState(
        JSON.stringify(["http://offline.test", "test"])
    );
    initial.cursor = 0;
    initial.remoteManifest = { fileManifestId: 1, entries: { a: "a.md" } };
    initial.docs.a = {
        basePath: "a.md",
        path: "a.md",
        observedHash: (await toHashedSnapshot({ content: bytes("original") }))
            .hash
    };
    const store = new MemoryPersistence({
        sync: initial,
        settings: {
            remoteUri: "http://offline.test",
            vaultName: "test",
            isSyncEnabled: false,
            syncIntervalMs: 0
        }
    });
    let client = await SyncClient.create({ fs: disk, persistence: store });
    try {
        const saved = store.snapshot();
        store.boundary = () => {
            throw new Error("content notifications must not save");
        };
        for (let edit = 0; edit < 20; edit++) {
            await disk.userWrite("a.md", bytes(`edit ${edit}`));
            await client.syncLocallyUpdatedFile({ relativePath: "a.md" });
        }
        await client.destroy();
        assert.deepEqual(store.snapshot(), saved);
        store.boundary = () => {};
        await disk.userWrite("a.md", bytes("latest offline bytes"));

        const uploaded: { id: string; value: string }[] = [];
        class DummySocket {
            static OPEN = 1;
            readyState = 3;
            onopen = null;
            onclose = null;
            onerror = null;
            onmessage = null;
            send() {}
            close() {}
        }
        const storedForStart = store.snapshot();
        storedForStart.settings!.isSyncEnabled = true;
        await store.save(storedForStart);
        client = await SyncClient.create({
            fs: disk,
            persistence: store,
            webSocket: DummySocket as unknown as typeof WebSocket,
            fetch: async (input, init) => {
                const url = String(input);
                if (url.endsWith("/config"))
                    return Response.json(
                        {
                            supportedApiVersion: SUPPORTED_API_VERSION,
                            isAuthenticated: true,
                            mergeableFileExtensions: ["md"],
                            serverVersion: "test"
                        },
                        { headers: { "X-Vault-Link-History": "0:empty" } }
                    );
                if (url.includes("/events-since"))
                    return Response.json(
                        { headEventId: 0, endEventId: 0, events: [] },
                        { headers: { "X-Vault-Link-History": "0:empty" } }
                    );
                if (init?.method === "PUT" && url.includes("/documents/")) {
                    const body = JSON.parse(String(init.body));
                    const id = url.split("/").at(-1)!;
                    uploaded.push({
                        id,
                        value: Buffer.from(
                            body.content.value,
                            "base64"
                        ).toString()
                    });
                    return Response.json(
                        {
                            type: "Accepted",
                            ...head(id, 1, "latest offline bytes")
                        },
                        { headers: { "X-Vault-Link-History": "1:head" } }
                    );
                }
                throw new Error(`Unexpected request: ${url}`);
            }
        });
        await client.start();
        assert.deepEqual(uploaded, [
            { id: "a", value: "latest offline bytes" }
        ]);
    } finally {
        store.boundary = () => {};
        await client.destroy();
    }
});

test("pending local events are consumed atomically on scan and never replayed after restart", async () => {
    const disk = new MemoryDisk();
    await disk.userWrite("d.md", bytes("A"));
    await disk.userWrite("b.md", bytes("B"));
    const initial = createEmptySyncState(
        JSON.stringify(["http://offline.test", "test"])
    );
    initial.cursor = 0;
    initial.remoteManifest = {
        fileManifestId: 1,
        entries: { a: "c.md", b: "b.md" }
    };
    initial.docs = {
        a: {
            basePath: "c.md",
            path: "c.md",
            observedHash: (await toHashedSnapshot({ content: bytes("A") })).hash
        },
        b: {
            basePath: "b.md",
            path: "b.md",
            observedHash: (await toHashedSnapshot({ content: bytes("B") })).hash
        }
    };
    initial.pendingEvents = [
        {
            type: LocalEventType.Move,
            oldPath: "c.md",
            relativePath: "d.md",
            changeId: "new-move"
        }
    ];
    const saved: StoredClient = {
        sync: initial,
        settings: { remoteUri: "http://offline.test", vaultName: "test" }
    };
    const persistence = new MemoryPersistence(saved);
    const store = await ClientStore.load(persistence, () => initial.vaultKey);
    const scanner = new LocalScanner(disk, {
        isIgnored: () => false,
        isOversized: () => false
    });
    const scan = await scanner.scanFull(store.state);
    await store.commitSync(scan.state, scan.consumedEventIds);
    assert.deepEqual(localFileManifestEntries(store.state), {
        a: "d.md",
        b: "b.md"
    });
    assert.equal(store.state.pendingEvents, undefined);
});

test("remote binary replacement and deletion do not create backup artifacts", async () => {
    let manifestCalls = 0;
    const f = await fixture(
        { "a.bin": "private edit" },
        {
            getEvents: async (after) =>
                after === 1 && manifestCalls++ === 0
                    ? {
                          headEventId: 2,
                          endEventId: 2,
                          events: [
                              {
                                  eventId: 2,
                                  requestId: "del",
                                  type: SyncEventType.FileManifest,
                                  fileManifest: {
                                      fileManifestId: 2,
                                      parentFileManifestId: 1,
                                      userId: "user",
                                      deviceId: "device",
                                      changes: { a: null }
                                  }
                              }
                          ]
                      }
                    : { headEventId: after, endEventId: after, events: [] }
        }
    );
    const seed = f.store.cloneSync();
    seed.cursor = 1;
    await f.store.commitSync(seed);
    await applyFilePlan(
        {
            fs: f.disk.session(),
            store: f.store,
            serverConfig: f.serverConfig,
            isProtectedFile: () => false
        },
        {
            target: f.store.cloneSync(),
            writes: {
                a: {
                    replacement: await toHashedSnapshot({
                        content: bytes("remote")
                    })
                }
            },
            assertRevision: () => {}
        }
    );
    assert.deepEqual(await f.disk.listFilesRecursively(), ["a.bin"]);
    assert.deepEqual(f.disk.userFiles(), new Map([["a.bin", bytes("remote")]]));
    await runOneSync(f);
    assert.deepEqual(await f.disk.listFilesRecursively(), []);
});

test("stale content recovery remains idempotent across a rename and network failure", async () => {
    let offline = true;
    let putCalls = 0;
    const f = await fixture(
        { "a.md": "local" },
        {
            getEvents: async (after) =>
                after === 0 && putCalls > 0
                    ? {
                          headEventId: 2,
                          endEventId: 2,
                          events: [
                              {
                                  eventId: 1,
                                  requestId: "r0",
                                  type: SyncEventType.Content,
                                  document: head("a", 1, "base")
                              },
                              {
                                  eventId: 2,
                                  requestId: "r1",
                                  type: SyncEventType.Content,
                                  document: head("a", 2, "remote")
                              }
                          ]
                      }
                    : { headEventId: after, endEventId: after, events: [] },
            putFileContent: async () => {
                putCalls++;
                if (putCalls === 1)
                    return { type: "StaleBase", ...head("a", 2, "remote") };
                return { type: "Accepted", ...head("a", 3, "local") };
            },
            pushFileManifest: async () => ({
                type: "Accepted",
                fileManifestId: 4
            }),
            getDocumentVersionContent: async ({ vaultUpdateId }) => {
                if (offline) throw new Error("offline");
                return bytes(vaultUpdateId === 1 ? "base" : "remote");
            }
        }
    );
    const seed = f.store.cloneSync();
    seed.docs.a.baseContent = {
        version: 1,
        hash: (await toHashedSnapshot({ content: bytes("base") })).hash
    };
    await f.store.commitSync(seed);
    await f.disk.userRename("a.md", "renamed.md");
    await f.loop.syncLocallyUpdatedFile({
        oldPath: "a.md",
        relativePath: "renamed.md"
    });
    await assert.rejects(runOneSync(f), /offline/);
    offline = false;
    await runOneSync(f);
    assert.equal(f.store.state.inFlight, undefined);
    assert.equal(f.store.state.docs.a?.path, "renamed.md");
});

test("conflict names respect component limits without imposing a total path limit", () => {
    const wanted = "a".repeat(235) + ".md";
    const allocated = allocatePortablePath(
        wanted,
        "00000000-0000-4000-8000-000000000001",
        [wanted]
    );
    assert(Buffer.byteLength(allocated) <= 255);
    assert(allocated.endsWith(".md"));
    assert.notEqual(allocated, wanted);
    const longPath = "folder/".repeat(100) + "note.md";
    assert.equal(allocatePortablePath(longPath, "id", []), longPath);
});

test("an unmaterialized file with a directory at its path is deconflicted", async () => {
    const f = await fixture(
        {},
        {
            getEvents: async () => ({
                headEventId: 0,
                endEventId: 0,
                events: []
            }),
            getDocumentVersionContent: async () => bytes("remote"),
            putFileContent: async (id) => ({
                type: "Accepted",
                ...head(id, 3, "local")
            }),
            pushFileManifest: async () => ({
                type: "Accepted",
                fileManifestId: 4
            })
        }
    );
    await f.disk.userWrite("folder/note.md", bytes("local"));
    const seed = f.store.cloneSync();
    seed.remoteManifest = { fileManifestId: 1, entries: { a: "folder" } };
    seed.docs.a = {
        basePath: "folder",
        path: "folder",
        remoteHead: { vaultUpdateId: 2, contentSize: 6 }
    };
    await f.store.commitSync(seed);
    await runOneSync(f);
    assert(
        [...f.disk.userFiles().values()].some(
            (value) => Buffer.from(value).toString() === "remote"
        )
    );
    assert(
        [...f.disk.userFiles().values()].some(
            (value) => Buffer.from(value).toString() === "local"
        )
    );
});

test("ignored materialized content survives remote deletion", async () => {
    const f = await fixture(
        { "a.md": "local" },
        {
            getEvents: async (after) =>
                after === 1
                    ? {
                          headEventId: 2,
                          endEventId: 2,
                          events: [
                              {
                                  eventId: 2,
                                  requestId: "del",
                                  type: SyncEventType.FileManifest,
                                  fileManifest: {
                                      fileManifestId: 2,
                                      parentFileManifestId: 1,
                                      userId: "user",
                                      deviceId: "device",
                                      changes: { a: null }
                                  }
                              }
                          ]
                      }
                    : { headEventId: after, endEventId: after, events: [] }
        }
    );
    const seed = f.store.cloneSync();
    seed.cursor = 1;
    await f.store.commitSync(seed);
    await f.settings.setSettings({ ignorePatterns: ["a.md"] });
    await runOneSync(f);
    assert.deepEqual(f.disk.userFiles(), new Map([["a.md", bytes("local")]]));
    assert.deepEqual(f.store.state.remoteManifest.entries, {});
});

test("unfinished initializeFromServerSnapshot cannot be rebound to another vault", async () => {
    const sync = createEmptySyncState(
        JSON.stringify(["http://example.test", "old"])
    );
    sync.docs.a = { path: "a.md", observedHash: "" };
    const persistence = new MemoryPersistence({
        settings: { remoteUri: "http://example.test", vaultName: "old" },
        sync
    });
    const client = await SyncClient.create({
        fs: new MemoryDisk(),
        persistence
    });
    try {
        await assert.rejects(
            client.setSettings({ vaultName: "new" }),
            /separate state store/
        );
        assert.equal(persistence.snapshot().settings!.vaultName, "old");
    } finally {
        await client.destroy();
    }
});

test("a permanent upload rejection surfaces without mutating disk and unblocks once the file shrinks", async () => {
    const sent: { id: string; content: string }[] = [];
    const f = await fixture(
        { "a.md": "too large", "b.md": "other" },
        {
            getEvents: async () => ({
                headEventId: 0,
                endEventId: 0,
                events: []
            }),
            putFileContent: async (id, request) => {
                const text =
                    request.content.type === "Snapshot"
                        ? Buffer.from(
                              request.content.value,
                              "base64"
                          ).toString()
                        : "";
                sent.push({ id, content: text });
                if (text === "too large")
                    throw new PermanentSyncError("HTTP 413");
                return {
                    type: "Accepted" as const,
                    ...head(id, sent.length, text)
                };
            }
        }
    );
    const seed = f.store.cloneSync();
    for (const doc of Object.values(seed.docs))
        doc.baseContent = { version: 1, hash: "previous" };
    await f.store.commitSync(seed);

    f.disk.boundary = (label) => {
        if (!label.startsWith("read:"))
            throw new Error("Unexpected filesystem mutation");
    };
    await assert.rejects(runOneSync(f), /413/);
    assert.deepEqual(sent, [{ id: "a", content: "too large" }]);
    f.disk.boundary = () => {};

    // Shrinking the file unblocks sync without getting wedged on the old payload.
    await f.disk.userWrite("a.md", bytes("small"));
    await f.loop.syncLocallyUpdatedFile({ relativePath: "a.md" });
    await runOneSync(f);
    assert.deepEqual(
        sent.map(({ id, content }) => `${id}:${content}`),
        ["a:too large", "a:small", "b:other"]
    );
    assert.equal(f.store.state.inFlight, undefined);
    assert.deepEqual((await f.disk.read("a.md"))?.content, bytes("small"));
});

test("a transient upload failure after commit resolves via /events-since without resending", async () => {
    let putCalls = 0;
    let capturedRequestId = "";
    const f = await fixture(
        { "a.md": "local" },
        {
            getEvents: async (after) =>
                after === 0 && capturedRequestId
                    ? {
                          headEventId: 1,
                          endEventId: 1,
                          events: [
                              {
                                  eventId: 1,
                                  requestId: capturedRequestId,
                                  type: SyncEventType.Content,
                                  document: head("a", 1, "local")
                              }
                          ]
                      }
                    : { headEventId: after, endEventId: after, events: [] },
            putFileContent: async (_id, request) => {
                putCalls++;
                capturedRequestId = request.requestId;
                throw new Error("lost upload reply");
            }
        }
    );
    await assert.rejects(runOneSync(f), /lost upload reply/);
    assert(f.store.state.inFlight?.content?.a);
    await runOneSync(f);
    assert.equal(putCalls, 1);
    assert.equal(f.store.state.docs.a?.baseContent?.version, 1);
    assert.equal(f.store.state.inFlight, undefined);
});

test("offline delete/recreate identities survive restarting before any network connection", async () => {
    const key = JSON.stringify(["http://offline.test", "test"]);
    const initial = createEmptySyncState(key);
    initial.cursor = 0;
    initial.remoteManifest = { fileManifestId: 1, entries: { a: "a.md" } };
    initial.docs.a = { basePath: "a.md", path: "a.md", observedHash: "" };
    const disk = new MemoryDisk();
    await disk.userWrite("a.md", bytes("same"));
    const persistence = new MemoryPersistence({
        sync: initial,
        settings: { remoteUri: "http://offline.test", vaultName: "test" }
    });
    const first = await SyncClient.create({ fs: disk, persistence });
    await disk.userDelete("a.md");
    await first.syncLocallyDeletedFile("a.md");
    await disk.userWrite("a.md", bytes("same"));
    await first.syncLocallyCreatedFile("a.md");
    await first.destroy();
    const store = await ClientStore.load(persistence, () => key);
    const scanner = new LocalScanner(disk, {
        isIgnored: () => false,
        isOversized: () => false
    });
    const scan = await scanner.scanFull(store.state);
    await store.commitSync(scan.state, scan.consumedEventIds);
    const entries = localFileManifestEntries(store.state);
    assert.equal(entries.a, undefined);
    assert.equal(
        Object.values(entries).filter((path) => path === "a.md").length,
        1
    );
});

test("offline notifications bind an otherwise empty client to its vault", async () => {
    const disk = new MemoryDisk();
    await disk.userWrite("a.md", bytes("local"));
    const persistence = new MemoryPersistence({
        settings: { remoteUri: "http://offline.test", vaultName: "test" }
    });
    const client = await SyncClient.create({ fs: disk, persistence });
    await client.syncLocallyCreatedFile("a.md");
    await assert.rejects(
        client.setSettings({ vaultName: "other" }),
        /separate state store/
    );
    await client.destroy();
    const stored = persistence.snapshot();
    stored.settings!.vaultName = "other";
    await persistence.save(stored);
    await assert.rejects(
        SyncClient.create({ fs: disk, persistence }),
        /separate state store/
    );
});

test("unignoring a deleted file resumes the deferred remote deletion without resurrection", async () => {
    let sent = false;
    const f = await fixture(
        { "a.md": "local" },
        {
            getEvents: async (after) =>
                !sent
                    ? ((sent = true),
                      {
                          headEventId: 2,
                          endEventId: 2,
                          events: [
                              {
                                  eventId: 2,
                                  requestId: "del",
                                  type: SyncEventType.FileManifest,
                                  fileManifest: {
                                      fileManifestId: 2,
                                      parentFileManifestId: 1,
                                      userId: "user",
                                      deviceId: "device",
                                      changes: { a: null }
                                  }
                              }
                          ]
                      })
                    : { headEventId: after, endEventId: after, events: [] }
        }
    );
    const seed = f.store.cloneSync();
    seed.cursor = 1;
    await f.store.commitSync(seed);
    await f.settings.setSettings({ ignorePatterns: ["a.md"] });
    await runOneSync(f);
    assert.equal(f.disk.userFiles().size, 1);

    await f.settings.setSettings({ ignorePatterns: [] });
    await runOneSync(f);
    assert.equal(f.disk.userFiles().size, 0);
    assert.deepEqual(localFileManifestEntries(f.store.state), {});
});

test("an ignored file does not move when a remote rename targets its path", async () => {
    let uploads = 0;
    const f = await fixture(
        { "a.md": "A", "b.md": "B" },
        {
            getEvents: async (after) =>
                after === 1
                    ? {
                          headEventId: 2,
                          endEventId: 2,
                          events: [
                              {
                                  eventId: 2,
                                  requestId: "ren",
                                  type: SyncEventType.FileManifest,
                                  fileManifest: {
                                      fileManifestId: 2,
                                      parentFileManifestId: 1,
                                      userId: "user",
                                      deviceId: "device",
                                      changes: { a: "c.md", b: "a.md" }
                                  }
                              }
                          ]
                      }
                    : { headEventId: after, endEventId: after, events: [] },
            pushFileManifest: async () => {
                uploads++;
                return { type: "Accepted", fileManifestId: 3 };
            }
        }
    );
    const seed = f.store.cloneSync();
    seed.cursor = 1;
    seed.docs.a.baseContent = { version: 1, hash: seed.docs.a.observedHash! };
    seed.docs.b.baseContent = { version: 1, hash: seed.docs.b.observedHash! };
    await f.store.commitSync(seed);
    await f.settings.setSettings({ ignorePatterns: ["a.md"] });
    await runOneSync(f);
    assert.equal(uploads, 0);
    assert.deepEqual(
        f.disk.userFiles(),
        new Map([
            ["a.md", bytes("A")],
            ["b.md", bytes("B")]
        ])
    );
});

for (const kind of ["path", "content"] as const) {
    test(`a remote ${kind} change that was reverted before observation preserves the local edit`, async () => {
        const f = await fixture(
            { "a.md": "local" },
            {
                getEvents: async (after) =>
                    after === 1
                        ? {
                              headEventId: 3,
                              endEventId: 3,
                              events: [2, 3].map((id) =>
                                  kind === "path"
                                      ? {
                                            eventId: id,
                                            requestId: String(id),
                                            type: SyncEventType.FileManifest,
                                            fileManifest: {
                                                fileManifestId: id,
                                                parentFileManifestId: id - 1,
                                                userId: "user",
                                                deviceId: "device",
                                                changes: {
                                                    a:
                                                        id === 2
                                                            ? "b.md"
                                                            : "a.md"
                                                }
                                            }
                                        }
                                      : {
                                            eventId: id,
                                            requestId: String(id),
                                            type: SyncEventType.Content,
                                            document: head(
                                                "a",
                                                id,
                                                id === 2 ? "temporary" : "base"
                                            )
                                        }
                              )
                          }
                        : { headEventId: after, endEventId: after, events: [] },
                getDocumentVersionContent: async ({ vaultUpdateId }) =>
                    bytes(vaultUpdateId === 2 ? "temporary" : "base"),
                putFileContent: async () => ({
                    type: "Accepted",
                    ...head("a", 4, "local")
                }),
                pushFileManifest: async () => ({
                    type: "Accepted",
                    fileManifestId: 5
                })
            }
        );
        const seed = f.store.cloneSync();
        seed.cursor = 1;
        seed.docs.a.baseContent = {
            version: 1,
            hash: (await toHashedSnapshot({ content: bytes("base") })).hash
        };
        await f.store.commitSync(seed);
        if (kind === "path") {
            await f.disk.userRename("a.md", "c.md");
            await f.loop.syncLocallyUpdatedFile({
                oldPath: "a.md",
                relativePath: "c.md"
            });
        }
        await runOneSync(f);
        assert.equal(
            f.store.state.docs.a?.path,
            kind === "path" ? "c.md" : "a.md"
        );
        assert.equal(
            Buffer.from(
                (await f.disk.read(f.store.state.docs.a!.path!))!.content
            ).toString(),
            "local"
        );
        assert(f.store.state.cursor! >= 3);
    });
}

test("concurrent settings updates cannot bind the engine to a different vault than its settings", async () => {
    const disk = new MemoryDisk();
    const persistence = new MemoryPersistence();
    const client = await SyncClient.create({ fs: disk, persistence });
    try {
        await Promise.all([
            client.setSettings({ vaultName: "changed" }),
            client.setSettings({ maxFileSizeMB: 20 })
        ]);
        const stored = persistence.snapshot();
        assert.equal(
            stored.sync!.vaultKey,
            JSON.stringify([
                stored.settings!.remoteUri,
                stored.settings!.vaultName
            ])
        );
        assert.equal(stored.settings!.maxFileSizeMB, 20);
    } finally {
        await client.destroy();
    }
});

test("destroy waits for an in-progress offline notification to become durable", async () => {
    const disk = new MemoryDisk();
    const persistence = new MemoryPersistence();
    const client = await SyncClient.create({ fs: disk, persistence });
    await disk.userWrite("a.md", bytes("local"));
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    persistence.boundary = async (label) => {
        if (label === "before:save") {
            reached.resolve();
            await release.promise;
        }
    };
    const notification = client.syncLocallyCreatedFile("a.md");
    await reached.promise;
    let destroyed = false;
    const destroying = client.destroy().then(() => {
        destroyed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(destroyed, false);
    release.resolve();
    await Promise.all([notification, destroying]);
});

test("ignoring a locally renamed file defers its move without forgetting the local rename", async () => {
    let manifestEvent = true;
    const f = await fixture(
        { "a.md": "local" },
        {
            getEvents: async (after) =>
                manifestEvent
                    ? ((manifestEvent = false),
                      {
                          headEventId: 2,
                          endEventId: 2,
                          events: [
                              {
                                  eventId: 2,
                                  requestId: "noop",
                                  type: SyncEventType.FileManifest,
                                  fileManifest: {
                                      fileManifestId: 2,
                                      parentFileManifestId: 1,
                                      userId: "user",
                                      deviceId: "device",
                                      changes: {}
                                  }
                              }
                          ]
                      })
                    : { headEventId: after, endEventId: after, events: [] },
            pushFileManifest: async () => ({
                type: "Accepted",
                fileManifestId: 3
            })
        }
    );
    const seed = f.store.cloneSync();
    seed.cursor = 1;
    seed.docs.a.baseContent = { version: 1, hash: seed.docs.a.observedHash! };
    await f.store.commitSync(seed);
    await f.disk.userRename("a.md", "ignored.md");
    await f.loop.syncLocallyUpdatedFile({
        oldPath: "a.md",
        relativePath: "ignored.md"
    });
    await f.settings.setSettings({ ignorePatterns: ["ignored.md"] });
    await runOneSync(f);
    assert.equal(f.store.state.remoteManifest.entries.a, "a.md");

    await f.settings.setSettings({ ignorePatterns: [] });
    await runOneSync(f);
    assert.equal(f.store.state.docs.a?.path, "ignored.md");
    assert.equal(
        Buffer.from((await f.disk.read("ignored.md"))!.content).toString(),
        "local"
    );
});

test("a notified deletion of an ignored file does not delete its server membership", async () => {
    const pushed: Record<string, string | null>[] = [];
    const f = await fixture(
        { "a.md": "local" },
        {
            getEvents: async () => ({
                headEventId: 0,
                endEventId: 0,
                events: []
            }),
            pushFileManifest: async (req) => {
                pushed.push(req.changes);
                return { type: "Accepted", fileManifestId: 2 };
            }
        }
    );
    const seed = f.store.cloneSync();
    seed.docs.a.baseContent = { version: 1, hash: seed.docs.a.observedHash! };
    await f.store.commitSync(seed);
    await f.settings.setSettings({ ignorePatterns: ["a.md"] });
    await f.disk.userDelete("a.md");
    await f.loop.syncLocallyDeletedFile("a.md");
    await runOneSync(f);
    assert.equal(pushed.length, 0);
    assert.equal(f.store.state.docs.a?.path, undefined);

    await f.settings.setSettings({ ignorePatterns: [] });
    await runOneSync(f);
    assert.deepEqual(pushed, [{ a: null }]);
});

test("an incoming ignored document cannot force an existing ignored file to move", async () => {
    const f = await fixture(
        { "a.md": "local" },
        {
            getEvents: async (after) =>
                after === 1
                    ? {
                          headEventId: 2,
                          endEventId: 2,
                          events: [
                              {
                                  eventId: 2,
                                  requestId: "r1",
                                  type: SyncEventType.FileManifest,
                                  fileManifest: {
                                      fileManifestId: 2,
                                      parentFileManifestId: 1,
                                      userId: "user",
                                      deviceId: "device",
                                      changes: { a: "b.md", other: "a.md" }
                                  }
                              }
                          ]
                      }
                    : { headEventId: after, endEventId: after, events: [] }
        }
    );
    const seed = f.store.cloneSync();
    seed.cursor = 1;
    await f.store.commitSync(seed);
    await f.settings.setSettings({ ignorePatterns: ["a.md", "*conflict*"] });
    await runOneSync(f);
    assert.deepEqual(f.disk.userFiles(), new Map([["a.md", bytes("local")]]));
    const entries = localFileManifestEntries(f.store.state);
    assert.equal(
        new Set(Object.values(entries)).size,
        Object.keys(entries).length
    );
});

test("notification saves cannot roll back an uncertain engine commit, even if the first reload fails", async () => {
    const key = JSON.stringify(["http://offline.test", "test"]);
    const initial = createEmptySyncState(key);
    initial.cursor = 0;
    const disk = new MemoryDisk();
    const backing = new MemoryPersistence({
        sync: initial,
        settings: { remoteUri: "http://offline.test", vaultName: "test" }
    });
    let failLoad = false;
    const persistence = {
        load: async () => {
            if (failLoad) {
                failLoad = false;
                throw new Error("reload failed");
            }
            return backing.load();
        },
        save: async (state: Parameters<typeof backing.save>[0]) =>
            backing.save(state)
    };
    const store = await ClientStore.load(persistence, () => key);
    const next = store.cloneSync();
    next.cursor = 2;
    backing.boundary = (label) => {
        if (label === "durable:save") {
            backing.boundary = () => {};
            throw new Error("durable save failed");
        }
    };
    await assert.rejects(store.commitSync(next), /durable save failed/);
    failLoad = true;
    await assert.rejects(
        store.appendPendingEvent({
            type: LocalEventType.Create,
            path: "a.md",
            changeId: "c1"
        }),
        /reload failed/
    );
    await store.flush();
    assert.equal(backing.snapshot().sync!.cursor, 2);
    assert.equal(store.state.cursor, 2);
});

test(
    "a settings listener can await client shutdown without deadlocking the lifecycle lock",
    { timeout: 1_000 },
    async () => {
        const client = await SyncClient.create({
            fs: new MemoryDisk(),
            persistence: new MemoryPersistence()
        });
        let notified = false;
        client.onSettingsChanged.add(async () => {
            await client.destroy();
            notified = true;
        });
        await client.setSettings({ maxFileSizeMB: 20 });
        assert(notified);
    }
);

for (const edited of [false, true]) {
    test(`hash-only history recovery preserves ${edited ? "an edit made after reset" : "a clean file"} across restart`, async () => {
        const remote = head("a", 2, "restored");
        let mismatch = true;
        let failSnapshot = true;
        const service = {
            getEvents: async () => {
                if (mismatch) {
                    mismatch = false;
                    throw new ServerHistoryChangedError("restored");
                }
                return { headEventId: 3, endEventId: 3, events: [] };
            },
            getVaultSnapshot: async () => {
                if (failSnapshot) {
                    failSnapshot = false;
                    throw new Error("offline during restart");
                }
                return {
                    headEventId: 3,
                    fileManifest: { fileManifestId: 3, entries: { a: "a.md" } },
                    documents: [remote]
                };
            },
            getDocumentVersionContent: async ({
                vaultUpdateId
            }: {
                vaultUpdateId: number;
            }) => {
                assert.equal(
                    vaultUpdateId,
                    2,
                    "never read a version from the abandoned history"
                );
                return bytes("restored");
            },
            putFileContent: async (id: string) => ({
                type: "Accepted" as const,
                ...head(id, 4, "my new edit")
            }),
            pushFileManifest: async () => ({
                type: "Accepted" as const,
                fileManifestId: 5
            })
        };
        let f = await fixture({ "a.md": "old branch" }, service);
        const digest = f.store.state.docs.a.observedHash!;
        const seed = f.store.cloneSync();
        seed.docs.a.baseContent = { version: 50, hash: digest };
        await f.store.commitSync(seed);

        await assert.rejects(runOneSync(f), /offline during restart/);
        assert.equal(f.store.state.cursor, undefined);
        assert.equal(f.store.state.docs.a?.recoveryHash, digest);

        if (edited) await f.disk.userWrite("a.md", bytes("my new edit"));
        f = await fixture({}, service, f);
        await runOneSync(f);
        assert(f.store.state.cursor! >= 3);
        assert.deepEqual(
            (await f.disk.read("a.md"))?.content,
            bytes("restored")
        );
        const entries = localFileManifestEntries(f.store.state);
        const other = Object.keys(entries).filter((id) => id !== "a");
        assert.equal(other.length, edited ? 1 : 0);
        if (edited) {
            assert.deepEqual(
                (await f.disk.read(entries[other[0]]))?.content,
                bytes("my new edit")
            );
        }
    });
}
