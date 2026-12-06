import {
    ClientStore,
    createEmptySyncState,
    type SyncState
} from "../sync-client/src/persistence/store";
import { Settings } from "../sync-client/src/persistence/settings";
import { SyncLoop } from "../sync-client/src/sync-operations/sync-loop";
import { toHashedSnapshot } from "../sync-client/src/snapshot";
import { Logger } from "../sync-client/src/tracing/logger";
import { SyncHistory } from "../sync-client/src/tracing/sync-history";
import { FixedSizeDocumentCache } from "../sync-client/src/utils/data-structures/fix-sized-cache";
import { EventListeners } from "../sync-client/src/utils/data-structures/event-listeners";
import type { ServerConfig } from "../sync-client/src/services/server-config";
import type { SyncService } from "../sync-client/src/services/sync-service";
import type { WebSocketManager } from "../sync-client/src/services/websocket-manager";
import { MemoryDisk, MemoryPersistence } from "./storage";

export const bytes = (text: string) => new TextEncoder().encode(text);
export const head = (id: string, version: number, content: string) => ({
    documentId: id,
    vaultUpdateId: version,
    contentSize: bytes(content).length,
    updatedDate: "2026-09-19T00:00:00Z",
    userId: "user",
    deviceId: "device"
});

export async function fixture(
    contents: Record<string, string> = { "a.md": "local" },
    service: Partial<SyncService> = {},
    recovered?: { disk: MemoryDisk; persistence: MemoryPersistence }
) {
    const disk = recovered?.disk ?? new MemoryDisk();
    const initial: SyncState = recovered
        ? structuredClone(
              recovered.persistence.snapshot().sync ??
                  createEmptySyncState("test")
          )
        : createEmptySyncState("test");
    if (!recovered) {
        initial.cursor = 0;
        const entries: Record<string, string> = {};
        for (const [path, content] of Object.entries(contents)) {
            await disk.userWrite(path, bytes(content));
            const id = path.split(".")[0] ?? path;
            entries[id] = path;
            initial.docs[id] = {
                basePath: path,
                path,
                observedHash: (
                    await toHashedSnapshot({ content: bytes(content) })
                ).hash
            };
        }
        initial.remoteManifest = {
            fileManifestId: 1,
            entries
        };
    }
    const persistence =
        recovered?.persistence ?? new MemoryPersistence({ sync: initial });
    const logger = new Logger();
    const store = await ClientStore.load(persistence, () => "test");
    const config = {
        getConfig: async () => ({ mergeableFileExtensions: ["md"] }),
        reset: () => {}
    } as unknown as ServerConfig;
    const settings = new Settings(logger, { syncIntervalMs: 0 }, async (next) =>
        store.saveSettings(next)
    );
    const websocket = {
        isWebSocketConnected: false,
        onWebSocketStatusChanged: new EventListeners(),
        onRemoteVaultUpdateReceived: new EventListeners()
    } as unknown as WebSocketManager;
    const contentCache = new FixedSizeDocumentCache(1024);
    const syncService = {
        historyCheckpoint: undefined,
        resetHistory: () => {},
        ...service
    } as unknown as SyncService;
    const loop = new SyncLoop({
        logger,
        store,
        settings,
        service: syncService,
        websocket,
        fs: disk.session(),
        serverConfig: config,
        history: new SyncHistory(logger),
        contentCache
    });
    return {
        disk,
        store,
        settings,
        loop,
        websocket,
        persistence,
        contentCache,
        serverConfig: config
    };
}
