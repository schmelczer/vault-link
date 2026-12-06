import {
    applyManifestUpdate,
    localFileManifestEntries
} from "../sync-client/src/sync-operations/manifest";
import { SyncEventType } from "../sync-client/src/services/protocol-types";
import assert from "node:assert/strict";
import { SUPPORTED_API_VERSION } from "../sync-client/src/consts";
import { PermanentSyncError } from "../sync-client/src/errors/errors";
import { test } from "node:test";
import { SyncClient } from "../sync-client/src/sync-client";
import { toHashedSnapshot } from "../sync-client/src/snapshot";
import { EventListeners } from "../sync-client/src/utils/data-structures/event-listeners";
import type { SyncService } from "../sync-client/src/services/sync-service";
import type { WebSocketManager } from "../sync-client/src/services/websocket-manager";
import type { PushFileManifest } from "../sync-client/src/services/types/PushFileManifest";
import { applyFilePlan } from "../sync-client/src/file-operations/file-apply";
import { LocalScanner } from "../sync-client/src/sync-operations/local-scan";
import { MemoryDisk, MemoryPersistence } from "./storage";
import { fixture, bytes, head } from "./sync-fixture";

async function runOneSync(f: Awaited<ReturnType<typeof fixture>>) {
    f.loop.start();
    try {
        await f.loop.waitUntilFinished();
    } finally {
        await f.loop.stop();
    }
}

test("ignored rename must not produce a duplicate submitted path", async () => {
    const pushed: PushFileManifest[] = [];
    const f = await fixture(
        { "a.md": "A", "b.md": "B" },
        {
            getEvents: async () => ({
                headEventId: 0,
                endEventId: 0,
                events: []
            }),
            pushFileManifest: async (req) => {
                pushed.push(req);
                return { type: "Accepted", fileManifestId: 2 };
            }
        }
    );
    const seed = f.store.cloneSync();
    for (const id of Object.keys(seed.docs)) {
        seed.docs[id].baseContent = {
            version: 1,
            hash: seed.docs[id].observedHash!
        };
    }
    await f.store.commitSync(seed);
    await f.disk.userRename("a.md", "ignored.md");
    await f.loop.syncLocallyUpdatedFile({
        oldPath: "a.md",
        relativePath: "ignored.md"
    });
    await f.disk.userRename("b.md", "a.md");
    await f.loop.syncLocallyUpdatedFile({
        oldPath: "b.md",
        relativePath: "a.md"
    });
    await f.settings.setSettings({ ignorePatterns: ["ignored.md"] });
    const parentBefore = structuredClone(f.store.state.remoteManifest);
    await runOneSync(f);
    assert.equal(pushed.length, 1);
    const { entries } = applyManifestUpdate(parentBefore, pushed[0], 2);
    assert.equal(
        new Set(Object.values(entries)).size,
        Object.keys(entries).length
    );
});

test("ignored untracked ancestor must remain in place", async () => {
    const f = await fixture(
        {},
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
                                      changes: { a: "private/note.md" }
                                  }
                              }
                          ]
                      }
                    : { headEventId: after, endEventId: after, events: [] },
            getDocumentMetadata: async () => head("a", 2, "remote"),
            getDocumentVersionContent: async () => bytes("remote"),
            pushFileManifest: async () => ({
                type: "Accepted",
                fileManifestId: 3
            })
        }
    );
    const seed = f.store.cloneSync();
    seed.cursor = 1;
    await f.store.commitSync(seed);
    await f.disk.userWrite("private", bytes("LOCAL PRIVATE"));
    await f.settings.setSettings({ ignorePatterns: ["private"] });
    await runOneSync(f);
    assert.deepEqual(await f.disk.read("private"), {
        content: bytes("LOCAL PRIVATE")
    });
});

test("oversized untracked file must remain in place", async () => {
    const f = await fixture(
        {},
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
                                      changes: { a: "a.md" }
                                  }
                              }
                          ]
                      }
                    : { headEventId: after, endEventId: after, events: [] },
            getDocumentMetadata: async () => head("a", 2, "R"),
            getDocumentVersionContent: async () => bytes("R"),
            pushFileManifest: async () => ({
                type: "Accepted",
                fileManifestId: 3
            })
        }
    );
    const seed = f.store.cloneSync();
    seed.cursor = 1;
    await f.store.commitSync(seed);
    await f.disk.userWrite("a.md", bytes("LOCAL OVERSIZED"));
    await f.settings.setSettings({ maxFileSizeMB: 5 / (1024 * 1024) });
    await runOneSync(f);
    assert.deepEqual(
        (await f.disk.read("a.md"))?.content,
        bytes("LOCAL OVERSIZED")
    );
});

test("rejected unknown success resolves via /events-since and uses submitted content as merge base", async () => {
    let capturedRequestId = "";
    let phase = 0;
    const f = await fixture(
        { "a.md": "base" },
        {
            getEvents: async (after) => {
                if (phase === 0)
                    return { headEventId: 1, endEventId: 1, events: [] };
                if (after === 1)
                    return {
                        headEventId: 3,
                        endEventId: 3,
                        events: [
                            {
                                eventId: 2,
                                requestId: capturedRequestId,
                                type: SyncEventType.Content,
                                document: head("a", 2, "base A")
                            },
                            {
                                eventId: 3,
                                requestId: "other",
                                type: SyncEventType.Content,
                                document: head("a", 3, "base A REMOTE")
                            }
                        ]
                    };
                return { headEventId: after, endEventId: after, events: [] };
            },
            putFileContent: async (_id, request) => {
                if (phase === 0) {
                    capturedRequestId = request.requestId;
                    throw new PermanentSyncError("HTTP 413");
                }
                return { type: "Accepted", ...head("a", 4, "base REMOTE") };
            },
            getDocumentVersionContent: async ({ vaultUpdateId }) =>
                bytes(
                    vaultUpdateId === 1
                        ? "base"
                        : vaultUpdateId === 2
                          ? "base A"
                          : "base A REMOTE"
                )
        }
    );
    const seed = f.store.cloneSync();
    seed.cursor = 1;
    seed.docs.a.baseContent = { version: 1, hash: seed.docs.a.observedHash! };
    await f.store.commitSync(seed);
    await f.disk.userWrite("a.md", bytes("base A"));
    await assert.rejects(runOneSync(f), /413/);
    assert(capturedRequestId);
    // User undoes edit locally; next sync observes our committed eventId=2 + remote eventId=3.
    await f.disk.userWrite("a.md", bytes("base"));
    phase = 1;
    await runOneSync(f);
    const result = Buffer.from((await f.disk.read("a.md"))!.content).toString();
    assert.equal(result, "base REMOTE");
});

test("bootstrap adopts same-path identity even after multiple notifications", async () => {
    const f = await fixture({});
    const seed = f.store.cloneSync();
    delete seed.cursor;
    seed.remoteManifest = { fileManifestId: 0, entries: {} };
    await f.store.commitSync(seed);
    await f.disk.userWrite("a.md", bytes("local a"));
    await f.loop.syncLocallyCreatedFile("a.md");
    await f.disk.userWrite("b.md", bytes("local b"));
    await f.loop.syncLocallyCreatedFile("b.md");
    const scanner = new LocalScanner(f.disk.session(), f.settings);
    const scan = await scanner.scanFull(f.store.state, { remoteA: "a.md" });
    await f.store.commitSync(scan.state, scan.consumedEventIds);
    assert.equal(f.store.state.docs.remoteA?.path, "a.md");
});

test("oversized remote head must not cause identical stale uploads forever", async () => {
    let attempts = 0;
    const remoteText = "R".repeat(20);
    const f = await fixture(
        { "a.md": "edit" },
        {
            getEvents: async () => ({
                headEventId: 0,
                endEventId: 0,
                events: []
            }),
            putFileContent: async () => {
                attempts++;
                return {
                    type: "StaleBase",
                    ...head("a", 2, remoteText)
                };
            }
        }
    );
    const seed = f.store.cloneSync();
    seed.docs.a.baseContent = {
        version: 1,
        hash: (await toHashedSnapshot({ content: bytes("base") })).hash
    };
    seed.docs.a.remoteHead = {
        vaultUpdateId: 2,
        contentSize: remoteText.length
    };
    await f.store.commitSync(seed);
    await f.settings.setSettings({ maxFileSizeMB: 10 / (1024 * 1024) });
    await runOneSync(f);
    assert.equal(attempts, 0);
    assert.equal(f.store.state.inFlight, undefined);
});

test("local undo of accepted-but-rejected manifest survives replay via /events-since", async () => {
    let capturedRequestId = "";
    let phase = 0;
    const pushed: Record<string, string | null>[] = [];
    const f = await fixture(
        { "a.md": "A" },
        {
            getEvents: async (after) => {
                if (phase === 0)
                    return { headEventId: 1, endEventId: 1, events: [] };
                if (after === 1)
                    return {
                        headEventId: 2,
                        endEventId: 2,
                        events: [
                            {
                                eventId: 2,
                                requestId: capturedRequestId,
                                type: SyncEventType.FileManifest,
                                fileManifest: {
                                    fileManifestId: 2,
                                    parentFileManifestId: 1,
                                    userId: "user",
                                    deviceId: "device",
                                    changes: { a: "b.md" }
                                }
                            }
                        ]
                    };
                return { headEventId: after, endEventId: after, events: [] };
            },
            pushFileManifest: async (req) => {
                if (phase === 0) {
                    capturedRequestId = req.requestId;
                    throw new PermanentSyncError("HTTP 413");
                }
                pushed.push(req.changes);
                return { type: "Accepted", fileManifestId: 3 };
            },
            getDocumentVersionContent: async () => bytes("A")
        }
    );
    const seed = f.store.cloneSync();
    seed.cursor = 1;
    seed.docs.a.baseContent = { version: 1, hash: seed.docs.a.observedHash! };
    await f.store.commitSync(seed);
    await f.disk.userRename("a.md", "b.md");
    await f.loop.syncLocallyUpdatedFile({
        oldPath: "a.md",
        relativePath: "b.md"
    });
    await assert.rejects(runOneSync(f), /413/);
    assert(capturedRequestId);
    // User undoes rename back to a.md; next sync sees our eventId=2 ("b.md") and preserves "a.md".
    await f.disk.userRename("b.md", "a.md");
    await f.loop.syncLocallyUpdatedFile({
        oldPath: "b.md",
        relativePath: "a.md"
    });
    phase = 1;
    await runOneSync(f);
    assert.equal(f.store.state.docs.a?.path, "a.md");
    assert.deepEqual(pushed, [{ a: "a.md" }]);
});

test("a settings update resumes the enabled engine", async () => {
    const f = await settingsLifecycleFixture();
    try {
        await f.client.setSettings({ maxFileSizeMB: 20 });
        assert.equal(f.client.settings.maxFileSizeMB, 20);
        assert.equal(f.store.snapshot().settings?.maxFileSizeMB, 20);
        const before = f.reads();
        await f.client.syncLocallyUpdatedFile({ relativePath: "absent.md" });
        await f.client.waitUntilFinished();
        assert(
            f.reads() > before,
            "notifications must still wake the enabled engine"
        );
    } finally {
        await f.client.destroy();
    }
});

test("a dirty cursor update must invalidate old precise positions", async () => {
    const { CursorTracker } = await import(
        "../sync-client/src/sync-operations/cursor-tracker"
    );
    const f = await fixture({ "a.md": "base" });
    const seed = f.store.cloneSync();
    seed.docs.a.baseContent = { version: 1, hash: seed.docs.a.observedHash! };
    await f.store.commitSync(seed);
    const ws = {
        isWebSocketConnected: true,
        onWebSocketStatusChanged: new EventListeners(),
        onRemoteCursorsUpdateReceived: new EventListeners(),
        updateLocalCursors: () => {}
    };
    const tracker = new CursorTracker(
        f.store,
        ws as unknown as WebSocketManager,
        f.disk.session(),
        new EventListeners()
    );
    let latest: import("../sync-client/src/types/maybe-outdated-client-cursors").MaybeOutdatedClientCursors[] =
        [];
    tracker.onRemoteCursorsUpdated.add((cursors) => {
        latest = cursors;
    });
    const clean = {
        userName: "other",
        deviceId: "other",
        documentsWithCursors: [
            {
                documentId: "a",
                relativePath: "a.md",
                vaultUpdateId: 1,
                cursors: [{ start: 0, end: 0 }]
            }
        ]
    };
    await ws.onRemoteCursorsUpdateReceived.triggerAsync([clean]);
    await ws.onRemoteCursorsUpdateReceived.triggerAsync([
        {
            ...clean,
            documentsWithCursors: [
                {
                    ...clean.documentsWithCursors[0],
                    vaultUpdateId: null,
                    cursors: [{ start: 100, end: 100 }]
                }
            ]
        }
    ]);
    assert.equal(latest[0]?.isOutdated, true);
    tracker.reset();
});

test("silent open WebSocket must eventually trigger catchup or reconnect", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    let opens = 0,
        eventReads = 0;
    class SilentWebSocket {
        static OPEN = 1;
        readyState = 1;
        onopen: ((event: object) => void) | null = null;
        onclose: ((event: { code: number; reason: string }) => void) | null =
            null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onerror: ((event: object) => void) | null = null;
        constructor(_url: string | URL) {
            opens++;
            queueMicrotask(() => this.onopen?.({}));
        }
        send(_message: string) {}
        close() {
            this.readyState = 3;
            this.onclose?.({ code: 1000, reason: "" });
        }
    }
    const store = new MemoryPersistence({
        settings: {
            isSyncEnabled: true,
            remoteUri: "http://silent.test",
            vaultName: "test",
            token: "test",
            syncIntervalMs: 0
        }
    });
    const client = await SyncClient.create({
        fs: new MemoryDisk(),
        persistence: store,
        webSocket: SilentWebSocket as unknown as typeof WebSocket,
        fetch: async (input) => {
            const path = String(input);
            if (path.endsWith("/config"))
                return Response.json(
                    {
                        supportedApiVersion: SUPPORTED_API_VERSION,
                        isAuthenticated: true,
                        mergeableFileExtensions: ["md"],
                        serverVersion: "test"
                    },
                    { headers: { "X-Vault-Link-History": "0:empty" } }
                );
            if (path.endsWith("/file-manifest"))
                return Response.json(
                    { type: "Accepted", fileManifestId: 0 },
                    { headers: { "X-Vault-Link-History": "0:empty" } }
                );
            if (path.endsWith("/vault-snapshot"))
                return Response.json(
                    {
                        headEventId: 0,
                        fileManifest: { fileManifestId: 0, entries: {} },
                        documents: []
                    },
                    { headers: { "X-Vault-Link-History": "0:empty" } }
                );
            if (path.includes("/events-since")) {
                eventReads++;
                return Response.json(
                    { headEventId: 0, endEventId: 0, events: [] },
                    { headers: { "X-Vault-Link-History": "0:empty" } }
                );
            }
            throw new Error("Unexpected request " + path);
        }
    });
    try {
        await client.start();
        const before = eventReads;
        context.mock.timers.tick(45_000);
        context.mock.timers.tick(3500);
        for (let i = 0; i < 30; i++) await Promise.resolve();
        assert(opens > 1 || eventReads > before);
    } finally {
        await client.destroy();
    }
});

test("oversized files should be filtered before reading complete snapshots", async () => {
    const f = await fixture({});
    await f.disk.userWrite("huge.bin", bytes("too big"));
    await f.settings.setSettings({ maxFileSizeMB: 1 / (1024 * 1024) });
    let reads = 0;
    f.disk.boundary = (label) => {
        if (label === "read:snapshot:huge.bin") reads++;
    };
    const scanner = new LocalScanner(f.disk.session(), f.settings);
    await scanner.scanFull(f.store.state);
    assert.equal(reads, 0);
});

test("permanent destination failure aborts the batch without committing the manifest", async () => {
    const f = await fixture({ "a.md": "A", "b.md": "B" });
    f.disk.boundary = (label) => {
        if (label === "before:mkdir:unsupported")
            throw Object.assign(new Error("filesystem path limit"), {
                code: "ENAMETOOLONG"
            });
    };
    const next = f.store.cloneSync();
    next.docs.a.path = "unsupported/a.md";
    next.docs.b.path = "good.md";
    next.remoteManifest = {
        fileManifestId: 2,
        entries: { a: "unsupported/a.md", b: "good.md" }
    };
    const original = f.store.cloneSync();
    await assert.rejects(
        applyFilePlan(
            {
                fs: f.disk.session(),
                store: f.store,
                serverConfig: f.serverConfig,
                isProtectedFile: () => false
            },
            { target: next, writes: {}, assertRevision: () => {} }
        ),
        { code: "ENAMETOOLONG" }
    );
    assert.deepEqual(f.store.state, original);
    assert.deepEqual([...f.disk.userFiles().keys()].sort(), ["a.md", "b.md"]);
    await f.settings.setSettings({ ignorePatterns: ["unsupported/**"] });
    assert.deepEqual(
        [...f.disk.userFiles().values()]
            .map((b) => Buffer.from(b).toString())
            .sort(),
        ["A", "B"]
    );
});

test("conflict allocation terminates when a truncated extension ends in a space", async () => {
    const { spawnSync } = await import("node:child_process");
    const modulePath = require.resolve(
        "../sync-client/src/utils/portable-path"
    );
    const result = spawnSync(
        process.execPath,
        [
            "--require",
            require.resolve("tsx/cjs"),
            "-e",
            `
        const {allocatePortablePath,validatePortablePaths} = require(${JSON.stringify(modulePath)});
        const name = 'a.' + 'x'.repeat(62) + ' ' + 'x'.repeat(100);
        const allocated = allocatePortablePath(name, 'new', [name]);
        validatePortablePaths([name, allocated]);
        if (Buffer.byteLength(allocated) > 255) process.exit(2);
    `
        ],
        { timeout: 3000, encoding: "utf8" }
    );
    assert.equal(result.status, 0, String(result.error ?? result.stderr));
});

for (const interrupted of [false, true]) {
    test(`paged catchup folds edits and reversions${interrupted ? " again after an interrupted fetch" : ""}`, async () => {
        const first = {
            headEventId: 3,
            endEventId: 2,
            events: [
                {
                    eventId: 2,
                    requestId: "remote-1",
                    type: SyncEventType.Content as const,
                    document: head("a", 2, "base REMOTE")
                }
            ]
        };
        const last = {
            headEventId: 3,
            endEventId: 3,
            events: [
                {
                    eventId: 3,
                    requestId: "remote-2",
                    type: SyncEventType.Content as const,
                    document: head("a", 3, "base")
                }
            ]
        };
        let fail = interrupted;
        let f: Awaited<ReturnType<typeof fixture>>;
        const fetchedAfter: number[] = [];
        const service: Partial<SyncService> = {
            getDocumentVersionContent: async () => bytes("base"),
            putFileContent: async () => ({
                type: "Accepted",
                ...head("a", 4, "base LOCAL")
            }),
            getEvents: async (after) => {
                fetchedAfter.push(after);
                if (after === 1) return first;
                if (after === 2) {
                    assert.equal(f.store.state.cursor, 1);
                    assert.deepEqual(
                        f.persistence.snapshot(),
                        saved,
                        "partial pages must not save metadata"
                    );
                    assert.deepEqual(
                        (await f.disk.read("a.md"))?.content,
                        bytes("base LOCAL")
                    );
                    if (fail) {
                        fail = false;
                        throw new Error("interrupted page fetch");
                    }
                    return last;
                }
                return { headEventId: after, endEventId: after, events: [] };
            }
        };
        f = await fixture({ "a.md": "base LOCAL" }, service);
        const seed = f.store.cloneSync();
        seed.cursor = 1;
        seed.docs.a.baseContent = {
            version: 1,
            hash: (await toHashedSnapshot({ content: bytes("base") })).hash
        };
        await f.store.commitSync(seed);
        const saved = f.persistence.snapshot();
        if (interrupted) {
            await assert.rejects(runOneSync(f), /interrupted page fetch/);
            f.disk.crash(true);
            f = await fixture({}, service, f);
        }
        await runOneSync(f);
        assert.deepEqual(fetchedAfter, interrupted ? [1, 2, 1, 2] : [1, 2]);
        assert(f.store.state.cursor! >= 3);
        assert.deepEqual(
            (await f.disk.read("a.md"))?.content,
            bytes("base LOCAL")
        );
    });
}

test("an ignored occupant arriving after the scan keeps its path and privacy", async () => {
    const uploadedContent: string[] = [];
    let f: Awaited<ReturnType<typeof fixture>>;
    f = await fixture(
        {},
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
                                      changes: { a: "private/note.md" }
                                  }
                              }
                          ]
                      }
                    : { headEventId: after, endEventId: after, events: [] },
            getDocumentMetadata: async () => head("a", 2, "remote"),
            getDocumentVersionContent: async () => {
                await f.disk.userWrite("private", bytes("SECRET"));
                return bytes("remote");
            },
            putFileContent: async (id, req) => {
                if (req.content.type === "Snapshot")
                    uploadedContent.push(
                        Buffer.from(req.content.value, "base64").toString()
                    );
                return { type: "Accepted", ...head(id, 3, "remote") };
            },
            pushFileManifest: async () => ({
                type: "Accepted",
                fileManifestId: 4
            })
        }
    );
    const seed = f.store.cloneSync();
    seed.cursor = 1;
    await f.store.commitSync(seed);
    await f.settings.setSettings({ ignorePatterns: ["private"] });
    await runOneSync(f);
    assert.deepEqual((await f.disk.read("private"))?.content, bytes("SECRET"));
    assert(!uploadedContent.includes("SECRET"));
});

test("content notifications during every snapshot do not starve a complete namespace scan", async () => {
    const f = await fixture({ "a.md": "A", "b.md": "B" });
    let notifications = 0;
    f.disk.boundary = async (label) => {
        if (
            label.startsWith("read:snapshot:") &&
            !label.includes(".vault-link-sync")
        ) {
            notifications++;
            await f.loop.syncLocallyUpdatedFile({
                relativePath: label.slice("read:snapshot:".length)
            });
        }
    };
    const scanner = new LocalScanner(f.disk.session(), f.settings);
    const scan = await scanner.scanFull(f.store.state);
    await f.store.commitSync(scan.state, scan.consumedEventIds);
    assert.equal(notifications, 2);
    assert.deepEqual(localFileManifestEntries(f.store.state), {
        a: "a.md",
        b: "b.md"
    });
});

for (const boundary of ["before:save", "durable:save"]) {
    test(`inFlight receipt resolves across paged replay after ${boundary} failure and process replacement`, async () => {
        let capturedRequestId = "";
        let phase = 0;
        let sawPut = false;
        const service: Partial<SyncService> = {
            getEvents: async (after) => {
                if (phase === 0)
                    return { headEventId: 1, endEventId: 1, events: [] };
                if (after === 1)
                    return {
                        headEventId: 3,
                        endEventId: 2,
                        events: [
                            {
                                eventId: 2,
                                requestId: capturedRequestId,
                                type: SyncEventType.Content as const,
                                document: head("a", 2, "base A")
                            }
                        ]
                    };
                if (after === 2)
                    return {
                        headEventId: 3,
                        endEventId: 3,
                        events: [
                            {
                                eventId: 3,
                                requestId: "other",
                                type: SyncEventType.Content as const,
                                document: head("a", 3, "base A REMOTE")
                            }
                        ]
                    };
                return { headEventId: after, endEventId: after, events: [] };
            },
            putFileContent: async (_id, request) => {
                if (phase === 0) {
                    capturedRequestId = request.requestId;
                    sawPut = true;
                    return { type: "Accepted", ...head("a", 2, "base A") };
                }
                return { type: "Accepted", ...head("a", 4, "base REMOTE") };
            },
            getDocumentVersionContent: async ({ vaultUpdateId }) =>
                bytes(
                    vaultUpdateId === 1
                        ? "base"
                        : vaultUpdateId === 2
                          ? "base A"
                          : "base A REMOTE"
                )
        };
        let f = await fixture({ "a.md": "base" }, service);
        const seed = f.store.cloneSync();
        seed.cursor = 1;
        seed.docs.a.baseContent = {
            version: 1,
            hash: seed.docs.a.observedHash!
        };
        await f.store.commitSync(seed);
        await f.disk.userWrite("a.md", bytes("base A"));
        f.persistence.boundary = (label) => {
            if (sawPut && label === boundary) throw new Error("injected crash");
        };
        await assert.rejects(runOneSync(f), /injected crash/);
        f.persistence.boundary = () => {};
        f.disk.crash(true);
        await f.disk.userWrite("a.md", bytes("base"));
        phase = 1;
        f = await fixture({}, service, f);
        await runOneSync(f);
        assert(f.store.state.cursor! >= 3);
        assert.deepEqual(
            (await f.disk.read("a.md"))?.content,
            bytes("base REMOTE")
        );
    });
}

test("initial vault settings bind the engine and survive restart", async () => {
    const disk = new MemoryDisk();
    const persistence = new MemoryPersistence({
        settings: {
            remoteUri: "http://test",
            vaultName: "old",
            isSyncEnabled: false
        }
    });
    class Socket {
        static OPEN = 1;
        readyState = 3;
        onopen = null;
        onclose = null;
        onerror = null;
        onmessage = null;
        send() {}
        close() {}
    }
    const options = {
        fs: disk,
        persistence,
        webSocket: Socket as unknown as typeof WebSocket,
        fetch: async (input: RequestInfo | URL) => {
            if (String(input).endsWith("/config"))
                return Response.json(
                    {
                        supportedApiVersion: SUPPORTED_API_VERSION,
                        isAuthenticated: true,
                        mergeableFileExtensions: ["md"],
                        serverVersion: "test"
                    },
                    { headers: { "X-Vault-Link-History": "0:empty" } }
                );
            if (String(input).endsWith("/vault-snapshot"))
                return Response.json(
                    {
                        headEventId: 0,
                        fileManifest: { fileManifestId: 0, entries: {} },
                        documents: []
                    },
                    { headers: { "X-Vault-Link-History": "0:empty" } }
                );
            return Response.json(
                { headEventId: 0, endEventId: 0, events: [] },
                { headers: { "X-Vault-Link-History": "0:empty" } }
            );
        }
    };
    let client = await SyncClient.create(options);
    try {
        await client.setSettings({ vaultName: "new", isSyncEnabled: true });
        await client.start();
        await client.destroy();
        client = await SyncClient.create(options);
        assert.equal(client.settings.vaultName, "new");
        await client.start();
    } finally {
        await client.destroy();
    }
});

test("disabling sync persists across reset without resuming the transport", async () => {
    const f = await settingsLifecycleFixture();
    try {
        const before = f.reads();
        await f.client.setSettings({ isSyncEnabled: false });
        assert.equal(f.store.snapshot().settings?.isSyncEnabled, false);
        await f.client.reset();
        assert.equal(f.client.settings.isSyncEnabled, false);
        assert.equal(f.reads(), before);
    } finally {
        await f.client.destroy();
    }
});

test("inFlight upload acknowledgement resolved via /events-since survives a local deletion", async () => {
    let capturedRequestId = "";
    let phase = 0;
    const f = await fixture(
        { "a.md": "base" },
        {
            getEvents: async (after) => {
                if (phase === 0)
                    return { headEventId: 1, endEventId: 1, events: [] };
                if (after === 1)
                    return {
                        headEventId: 2,
                        endEventId: 2,
                        events: [
                            {
                                eventId: 2,
                                requestId: capturedRequestId,
                                type: SyncEventType.Content,
                                document: head("a", 2, "edited")
                            }
                        ]
                    };
                return { headEventId: after, endEventId: after, events: [] };
            },
            putFileContent: async (_id, req) => {
                capturedRequestId = req.requestId;
                throw new PermanentSyncError("HTTP 413 after lost success");
            },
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
    await f.disk.userWrite("a.md", bytes("edited"));
    await assert.rejects(runOneSync(f), /413/);
    await f.disk.userDelete("a.md");
    await f.loop.syncLocallyDeletedFile("a.md");
    phase = 1;
    await runOneSync(f);
    assert.equal(f.store.state.inFlight, undefined);
    assert.deepEqual(localFileManifestEntries(f.store.state), {});
    assert.equal(await f.disk.read("a.md"), undefined);
});

async function settingsLifecycleFixture() {
    let eventReads = 0;
    let onClose = () => {};
    class Socket {
        static OPEN = 1;
        readyState = 1;
        onopen: (() => void) | null = null;
        onclose: ((event: { code: number; reason: string }) => void) | null =
            null;
        constructor() {
            queueMicrotask(() => this.onopen?.());
        }
        send() {}
        close() {
            onClose();
            this.readyState = 3;
            this.onclose?.({ code: 1000, reason: "" });
        }
    }
    const store = new MemoryPersistence({
        settings: {
            remoteUri: "http://test",
            vaultName: "test",
            isSyncEnabled: true
        }
    });
    const client = await SyncClient.create({
        fs: new MemoryDisk(),
        persistence: store,
        webSocket: Socket as unknown as typeof WebSocket,
        fetch: async (input) => {
            const path = String(input);
            if (path.endsWith("/config"))
                return Response.json(
                    {
                        supportedApiVersion: SUPPORTED_API_VERSION,
                        isAuthenticated: true,
                        mergeableFileExtensions: ["md"],
                        serverVersion: "test"
                    },
                    { headers: { "X-Vault-Link-History": "0:empty" } }
                );
            if (path.endsWith("/file-manifest"))
                return Response.json(
                    { type: "Accepted", fileManifestId: 0 },
                    { headers: { "X-Vault-Link-History": "0:empty" } }
                );
            if (path.endsWith("/vault-snapshot"))
                return Response.json(
                    {
                        headEventId: 0,
                        fileManifest: { fileManifestId: 0, entries: {} },
                        documents: []
                    },
                    { headers: { "X-Vault-Link-History": "0:empty" } }
                );
            if (path.includes("/events-since")) {
                eventReads++;
                return Response.json(
                    { headEventId: 0, endEventId: 0, events: [] },
                    { headers: { "X-Vault-Link-History": "0:empty" } }
                );
            }
            throw new Error("Unexpected request " + path);
        }
    });
    await client.start();
    return {
        client,
        store,
        reads: () => eventReads,
        onClose: (fn: () => void) => {
            onClose = fn;
        }
    };
}

for (const boundary of ["before:save", "durable:save"]) {
    test(`settings save failure at ${boundary} leaves the client recoverable and resumed`, async () => {
        const f = await settingsLifecycleFixture();
        try {
            let failed = false;
            f.store.boundary = (label) => {
                if (label === boundary && !failed) {
                    failed = true;
                    throw new Error("settings save failed");
                }
            };
            await assert.rejects(
                f.client.setSettings({ maxFileSizeMB: 20 }),
                /settings save failed/
            );
            assert(failed);
            f.store.boundary = () => {};
            await f.client.setSettings({ maxFileSizeMB: 20 });
            assert.equal(f.client.settings.maxFileSizeMB, 20);
            const before = f.reads();
            await f.client.syncLocallyUpdatedFile({
                relativePath: "absent.md"
            });
            await f.client.waitUntilFinished();
            assert(
                f.reads() > before,
                "the enabled engine must resume after any settings-phase save failure"
            );
        } finally {
            await f.client.destroy();
        }
    });
}

test("a caller cannot mutate settings while transports are being paused", async () => {
    const f = await settingsLifecycleFixture();
    const change = {
        maxFileSizeMB: 20,
        vaultName: "test",
        ignorePatterns: ["private/**"]
    };
    try {
        f.onClose(() => {
            change.vaultName = "wrong-vault";
            change.ignorePatterns.push("**");
        });
        await f.client.setSettings(change);
        assert.equal(f.client.settings.vaultName, "test");
        assert.deepEqual(f.client.settings.ignorePatterns, ["private/**"]);
        assert.equal(
            f.store.snapshot().sync?.vaultKey,
            JSON.stringify(["http://test", "test"])
        );
    } finally {
        await f.client.destroy();
    }
});
