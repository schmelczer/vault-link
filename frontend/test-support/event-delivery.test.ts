import assert from "node:assert/strict";
import { test } from "node:test";
import {
    ClientStore,
    createEmptySyncState,
    hasInFlightUploads
} from "../sync-client/src/persistence/store";
import { Settings } from "../sync-client/src/persistence/settings";
import type { ServerConfig } from "../sync-client/src/services/server-config";
import type { SyncService } from "../sync-client/src/services/sync-service";
import type { WebSocketManager } from "../sync-client/src/services/websocket-manager";
import type { EventBatch } from "../sync-client/src/services/types/EventBatch";
import type { EventRecord } from "../sync-client/src/services/types/EventRecord";
import { SyncLoop } from "../sync-client/src/sync-operations/sync-loop";
import { Logger } from "../sync-client/src/tracing/logger";
import { SyncHistory } from "../sync-client/src/tracing/sync-history";
import { EventListeners } from "../sync-client/src/utils/data-structures/event-listeners";
import { FixedSizeDocumentCache } from "../sync-client/src/utils/data-structures/fix-sized-cache";
import { MemoryDisk, MemoryPersistence } from "./storage";

for (const [count, delivery] of [
    [1, "before the loop"],
    [9, "before the loop"],
    [3, "during the first batch"]
] as const) {
    test(
        `${count} WS hints delivered ${delivery} catch up through HTTP without polling`,
        { timeout: 5_000 },
        async () => {
            const logger = new Logger();
            const initial = createEmptySyncState("event-delivery");
            initial.cursor = 0;
            const persistence = new MemoryPersistence({ sync: initial });
            const store = await ClientStore.load(
                persistence,
                () => initial.vaultKey
            );
            const settings = new Settings(
                logger,
                { syncIntervalMs: 0 },
                async () => {}
            );
            assert.equal(settings.getSettings().syncIntervalMs, 0);
            const disk = new MemoryDisk();
            const initializing = Promise.withResolvers<void>();
            const initialized = Promise.withResolvers<void>();
            const firstBatch = Promise.withResolvers<void>();
            const continueBatch = Promise.withResolvers<void>();
            let heldBatch = false;
            const applied: number[] = [];
            persistence.boundary = async (label) => {
                if (label !== "durable:save") return;
                const cursor = persistence.snapshot().sync!.cursor;
                if (cursor && applied.at(-1) !== cursor) applied.push(cursor);
                if (
                    delivery === "during the first batch" &&
                    cursor === 1 &&
                    !heldBatch
                ) {
                    heldBatch = true;
                    firstBatch.resolve();
                    await continueBatch.promise;
                }
            };
            const config = {
                getConfig: async () => {
                    initializing.resolve();
                    await initialized.promise;
                    return { mergeableFileExtensions: ["md"] };
                },
                reset: () => {}
            } as unknown as ServerConfig;
            const events: EventRecord[] = Array.from(
                { length: count },
                (_, index) => ({
                    eventId: index + 1,
                    requestId: `manifest-${index + 1}`,
                    type: "fileManifest",
                    fileManifest: {
                        fileManifestId: index + 1,
                        parentFileManifestId: index,
                        userId: "user",
                        deviceId: "device",
                        changes: {}
                    }
                })
            );
            let available: number = delivery === "before the loop" ? count : 1;
            const fetchedAfter: number[] = [];
            const service = {
                historyCheckpoint: undefined,
                resetHistory: () => {},
                getEvents: async (after: number): Promise<EventBatch> => {
                    fetchedAfter.push(after);
                    return {
                        headEventId: available,
                        endEventId: available,
                        events: events.filter(
                            (event) =>
                                event.eventId > after &&
                                event.eventId <= available
                        )
                    };
                }
            } as unknown as SyncService;
            const websocket = {
                isWebSocketConnected: true,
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
                service,
                websocket: websocket as unknown as WebSocketManager,
                fs: disk.session(),
                serverConfig: config,
                history: new SyncHistory(logger),
                contentCache: new FixedSizeDocumentCache(1024)
            });
            const deliver = async (event: EventRecord) => {
                await websocket.onRemoteVaultUpdateReceived.triggerAsync(
                    event.eventId
                );
            };
            try {
                loop.start();
                await initializing.promise;
                if (delivery === "before the loop") {
                    for (const event of events) await deliver(event);
                    initialized.resolve();
                } else {
                    await deliver(events[0]);
                    initialized.resolve();
                    await firstBatch.promise;
                    available = count;
                    for (const event of events.slice(1)) await deliver(event);
                    continueBatch.resolve();
                }
                await loop.waitUntilFinished();
                assert.equal(
                    store.state.cursor,
                    count,
                    "Client became idle with already-delivered events unapplied"
                );
                assert.deepEqual(
                    applied,
                    delivery === "before the loop" ? [count] : [1, count],
                    "Each HTTP catchup commits its final cursor"
                );
                assert.deepEqual(
                    fetchedAfter,
                    delivery === "before the loop" ? [0] : [0, 1]
                );
                assert.equal(store.state.remoteManifest.fileManifestId, count);
                assert.equal(hasInFlightUploads(store.state.inFlight), false);
                assert.equal(loop.isBusy, false);
            } finally {
                initialized.resolve();
                continueBatch.resolve();
                await loop.stop();
            }
        }
    );
}
