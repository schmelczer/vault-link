import {
    Database,
    createEmptyDatabase,
    type StoredDatabase
} from "../sync-client/src/persistence/database";
import { Settings } from "../sync-client/src/persistence/settings";
import { FileApplication } from "../sync-client/src/file-operations/file-application";
import { Syncer } from "../sync-client/src/sync-operations/syncer";
import { toHashedSnapshot } from "../sync-client/src/snapshot";
import { Logger } from "../sync-client/src/tracing/logger";
import { SyncHistory } from "../sync-client/src/tracing/sync-history";
import { FixedSizeDocumentCache } from "../sync-client/src/utils/data-structures/fix-sized-cache";
import { EventListeners } from "../sync-client/src/utils/data-structures/event-listeners";
import type { ServerConfig } from "../sync-client/src/services/server-config";
import type { SyncService } from "../sync-client/src/services/sync-service";
import type { WebSocketManager } from "../sync-client/src/services/websocket-manager";
import { MemoryDisk, MemoryPersistence } from "./storage";
import type { LocalEvent } from "../sync-client/src/sync-operations/local-events";
import { LocalEventJournal } from "../sync-client/src/sync-operations/local-event-journal";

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
    const initial = recovered
        ? (recovered.persistence.snapshot().database as StoredDatabase)
        : createEmptyDatabase("test");
    if (!recovered) {
        initial.lastSeenUpdateId = 0;
        for (const [path, content] of Object.entries(contents)) {
            await disk.userWrite(path, bytes(content));
            const id = path.split(".")[0];
            initial.actualFileManifest[id] = path;
            initial.documents[id] = {
                observedHash: (
                    await toHashedSnapshot({ content: bytes(content) })
                ).hash
            };
        }
        initial.parentFileManifest = {
            fileManifestId: 1,
            entries: { ...initial.actualFileManifest }
        };
    }
    const persistence =
        recovered?.persistence ?? new MemoryPersistence({ database: initial });
    const logger = new Logger();
    const database = new Database(
        initial,
        "test",
        async (next) => persistence.save({ database: next }),
        async () => (await persistence.load()).database as StoredDatabase
    );
    const config = {
        getConfig: async () => ({ mergeableFileExtensions: ["md"] }),
        reset: () => {}
    } as unknown as ServerConfig;
    const settings = new Settings(
        logger,
        { syncIntervalMs: 0 },
        async () => {}
    );
    const changes: LocalEvent[] = [];
    const files = new FileApplication(
        disk.session(),
        database,
        config,
        undefined,
        (path, size) => settings.isIgnored(path) || settings.isOversized(size)
    );
    const localEvents = new LocalEventJournal(
        async () => files.readWorkingIdentityState(),
        () => syncer.requestSync(),
        { entries: changes, save: async () => {} }
    );
    const websocket = {
        onWebSocketStatusChanged: new EventListeners(),
        onRemoteVaultUpdateReceived: new EventListeners()
    } as unknown as WebSocketManager;
    const contentCache = new FixedSizeDocumentCache(1024);
    const syncer: Syncer = new Syncer({
        logger,
        database,
        settings,
        service: service as SyncService,
        websocket,
        files,
        serverConfig: config,
        history: new SyncHistory(logger),
        contentCache,
        localEvents
    });
    return {
        disk,
        database,
        files,
        settings,
        syncer,
        localEvents,
        engine: syncer.engine,
        persistence,
        changes,
        contentCache
    };
}
