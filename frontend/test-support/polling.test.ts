import { SyncEventType } from "../sync-client/src/services/protocol-types";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    ClientStore,
    createEmptySyncState
} from "../sync-client/src/persistence/store";
import { Settings } from "../sync-client/src/persistence/settings";
import { SyncLoop } from "../sync-client/src/sync-operations/sync-loop";
import { toHashedSnapshot } from "../sync-client/src/snapshot";
import { Logger } from "../sync-client/src/tracing/logger";
import { SyncHistory } from "../sync-client/src/tracing/sync-history";
import { FixedSizeDocumentCache } from "../sync-client/src/utils/data-structures/fix-sized-cache";
import { EventListeners } from "../sync-client/src/utils/data-structures/event-listeners";
import type { SyncService } from "../sync-client/src/services/sync-service";
import type { ServerConfig } from "../sync-client/src/services/server-config";
import type { WebSocketManager } from "../sync-client/src/services/websocket-manager";
import type { EventBatch } from "../sync-client/src/services/types/EventBatch";
import type { EventRecord } from "../sync-client/src/services/types/EventRecord";
import type { PutFileContent } from "../sync-client/src/services/types/PutFileContent";
import { MemoryDisk, MemoryPersistence } from "./storage";

const documentId = "00000000-0000-4000-8000-000000000001";
const interval = 1_000;
const retryInterval = 75;
const bytes = (text: string) => new TextEncoder().encode(text);

async function fixture(syncIntervalMs: number | undefined) {
    const disk = new MemoryDisk();
    await disk.userWrite("note.bin", bytes("base"));
    let headEventId = 2;
    const versions = new Map([[1, bytes("base")]]);
    const head = (version: number) => ({
        documentId,
        vaultUpdateId: version,
        contentSize: versions.get(version)!.length,
        updatedDate: "2026-09-20T00:00:00Z",
        userId: "user",
        deviceId: "device"
    });
    let latest = head(1);
    const events: EventRecord[] = [];
    const writes: PutFileContent[] = [];
    let eventReads = 0;
    let failNextRead = false;
    const publishContent = (content: Uint8Array, requestId: string) => {
        const eventId = ++headEventId;
        versions.set(eventId, new Uint8Array(content));
        latest = head(eventId);
        events.push({
            eventId,
            requestId,
            type: SyncEventType.Content,
            document: latest
        });
        return latest;
    };
    const batch = (after = 2): EventBatch =>
        structuredClone({
            headEventId,
            endEventId: headEventId,
            events: events.filter((event) => event.eventId > after)
        });
    const service: Partial<SyncService> = {
        historyCheckpoint: undefined,
        resetHistory: () => {},
        getEvents: async (after) => {
            eventReads++;
            if (failNextRead) {
                failNextRead = false;
                throw new Error("offline");
            }
            return batch(after);
        },
        getDocumentVersionContent: async ({ vaultUpdateId }) => {
            const content = versions.get(vaultUpdateId);
            assert(content, `Missing immutable version ${vaultUpdateId}`);
            return content.slice();
        },
        putFileContent: async (id, request) => {
            assert.equal(id, documentId);
            assert.equal(request.parentVersionId, latest.vaultUpdateId);
            assert(request.content.type === "Snapshot");
            writes.push(structuredClone(request));
            return {
                type: "Accepted",
                ...publishContent(
                    Buffer.from(request.content.value, "base64"),
                    request.requestId
                )
            };
        }
    };
    const initial = createEmptySyncState("polling-test");
    initial.cursor = 2;
    initial.remoteManifest = {
        fileManifestId: 2,
        entries: { [documentId]: "note.bin" }
    };
    const digest = (await toHashedSnapshot({ content: bytes("base") })).hash;
    initial.docs[documentId] = {
        basePath: "note.bin",
        path: "note.bin",
        observedHash: digest,
        baseContent: { version: latest.vaultUpdateId, hash: digest }
    };
    const persistence = new MemoryPersistence({ sync: initial });
    const logger = new Logger();
    const store = await ClientStore.load(persistence, () => initial.vaultKey);
    const settings = new Settings(
        logger,
        { syncIntervalMs, networkRetryIntervalMs: retryInterval },
        async () => {}
    );
    const config = {
        getConfig: async () => ({ mergeableFileExtensions: [] }),
        reset: () => {}
    } as unknown as ServerConfig;
    const websocket = {
        isWebSocketConnected: false,
        onWebSocketStatusChanged: new EventListeners<
            (connected: boolean) => unknown
        >(),
        onRemoteVaultUpdateReceived: new EventListeners<
            (headEventId: number) => Promise<void>
        >()
    };
    const loop = new SyncLoop({
        logger,
        store,
        settings,
        service: service as SyncService,
        websocket: websocket as unknown as WebSocketManager,
        fs: disk.session(),
        serverConfig: config,
        history: new SyncHistory(logger),
        contentCache: new FixedSizeDocumentCache(0)
    });
    return {
        disk,
        store,
        loop,
        writes,
        head: () => headEventId,
        websocket,
        reads: () => eventReads,
        serverContent: () => versions.get(latest.vaultUpdateId),
        failNextRead: () => {
            failNextRead = true;
        },
        changeRemote: () => {
            publishContent(bytes("remote edit"), "remote-content");
            const eventId = ++headEventId;
            events.push({
                eventId,
                requestId: "remote-rename",
                type: SyncEventType.FileManifest,
                fileManifest: {
                    fileManifestId: eventId,
                    parentFileManifestId: 2,
                    userId: "user",
                    deviceId: "device",
                    changes: { [documentId]: "renamed.bin" }
                }
            });
        }
    };
}

for (const syncIntervalMs of [undefined, 0, interval]) {
    for (const side of ["local", "remote"] as const) {
        test(`${side} changes without notifications ${syncIntervalMs ? "are recovered by explicit polling" : `remain unobserved when polling is ${syncIntervalMs === 0 ? "zero" : "unset"}`}`, async (context) => {
            context.mock.timers.enable({ apis: ["setTimeout"] });
            const f = await fixture(syncIntervalMs);
            try {
                f.loop.start();
                await f.loop.waitUntilFinished();
                const reads = f.reads();
                if (side === "local")
                    await f.disk.userWrite("note.bin", bytes("local edit"));
                else f.changeRemote();
                const assertUnobserved = () => {
                    assert.equal(
                        f.reads(),
                        reads,
                        "A hidden wakeup fetched events"
                    );
                    assert.equal(f.store.state.cursor, 2);
                    assert.equal(f.writes.length, 0);
                    assert.deepEqual(
                        f.serverContent(),
                        bytes(side === "local" ? "base" : "remote edit")
                    );
                    assert.deepEqual(
                        f.disk.userFiles(),
                        new Map([
                            [
                                "note.bin",
                                bytes(side === "local" ? "local edit" : "base")
                            ]
                        ])
                    );
                };
                context.mock.timers.tick(
                    syncIntervalMs ? interval - 1 : 60_000
                );
                await f.loop.waitUntilFinished();
                assertUnobserved();
                if (syncIntervalMs) context.mock.timers.tick(1);
                else if (side === "local")
                    await f.loop.syncLocallyUpdatedFile({
                        relativePath: "note.bin"
                    });
                else
                    await f.websocket.onRemoteVaultUpdateReceived.triggerAsync(
                        f.head()
                    );
                await f.loop.waitUntilFinished();
                const content = bytes(
                    side === "local" ? "local edit" : "remote edit"
                );
                const path = side === "local" ? "note.bin" : "renamed.bin";
                assert.deepEqual(f.serverContent(), content);
                assert.deepEqual(
                    f.disk.userFiles(),
                    new Map([[path, content]])
                );
                assert.equal(f.store.state.docs[documentId]?.path, path);
                assert.equal(f.store.state.cursor, side === "local" ? 3 : 4);
                assert.equal(f.loop.isBusy, false);
                assert.equal(f.writes.length, side === "local" ? 1 : 0);
                if (syncIntervalMs) {
                    const beforeNextPoll = f.reads();
                    context.mock.timers.tick(interval);
                    await f.loop.waitUntilFinished();
                    assert.equal(
                        f.reads(),
                        beforeNextPoll + 1,
                        "Polling stopped after its first successful run"
                    );
                    assert.equal(
                        f.writes.length,
                        side === "local" ? 1 : 0,
                        "An idle poll resubmitted unchanged content"
                    );
                }
                await f.loop.stop();
                const stoppedReads = f.reads();
                context.mock.timers.tick(60_000);
                await f.loop.waitUntilFinished();
                assert.equal(
                    f.reads(),
                    stoppedReads,
                    "Polling continued after stop"
                );
            } finally {
                await f.loop.stop();
                context.mock.timers.reset();
            }
        });
    }
}

test("transient failures retry with polling disabled, then leave the client idle", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const f = await fixture(0);
    try {
        f.changeRemote();
        f.failNextRead();
        f.loop.start();
        await assert.rejects(f.loop.waitUntilFinished(), /offline/);
        const reads = f.reads();
        context.mock.timers.tick(retryInterval - 1);
        await assert.rejects(f.loop.waitUntilFinished(), /offline/);
        assert.equal(f.reads(), reads);
        context.mock.timers.tick(1);
        await f.loop.waitUntilFinished();
        assert.equal(f.reads(), reads + 1);
        assert.deepEqual(
            f.disk.userFiles(),
            new Map([["renamed.bin", bytes("remote edit")]])
        );
        assert.equal(f.store.state.cursor, 4);
        assert.equal(f.loop.isBusy, false);
        context.mock.timers.tick(60_000);
        await f.loop.waitUntilFinished();
        assert.equal(
            f.reads(),
            reads + 1,
            "Network retries became clean-state polling"
        );
    } finally {
        await f.loop.stop();
        context.mock.timers.reset();
    }
});

test("a failed WebSocket connection catches up over HTTP even when polling is disabled", async () => {
    const f = await fixture(0);
    try {
        f.loop.start();
        await f.loop.waitUntilFinished();
        f.changeRemote();
        f.websocket.onWebSocketStatusChanged.trigger(false);
        await f.loop.waitUntilFinished();
        assert.equal(f.store.state.cursor, 4);
        assert.deepEqual(
            f.disk.userFiles(),
            new Map([["renamed.bin", bytes("remote edit")]])
        );
    } finally {
        await f.loop.stop();
    }
});
