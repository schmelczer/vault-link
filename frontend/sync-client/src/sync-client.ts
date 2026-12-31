import type { SyncFailure } from "./errors/errors";
import {
    ClientStore,
    type MetadataPersistenceProvider
} from "./persistence/store";
import { isSyncStateEmpty, type RemoteDocMeta } from "./persistence/state";
import type { SyncSettings } from "./persistence/settings";
import type { FileSystemOperations } from "./file-operations/filesystem-operations";
import { restoreDeleted, restoreVersion } from "./sync-operations/restore";
import { Logger } from "./tracing/logger";
import { historyView, type SyncHistoryView } from "./tracing/sync-history";
import type {
    ConnectionResult,
    DocumentVersion,
    HistoryVersion,
    DeletedDocument,
    TrashPage
} from "./services/sync-service";
import type { HttpTransport } from "./services/http-transport";
import type { SyncClock } from "./services/clock";
import type { WebSocketConstructor } from "./services/websocket-manager";
import {
    pendingTransfers,
    type IndexedFile,
    type PendingTransfers
} from "./sync-operations/pending-transfers";
import type { TransferProgress } from "./sync-operations/transfer-progress";
import {
    type DocumentIdInput,
    type PathInput,
    type UpdateIdInput,
    type DocumentId,
    parseRelativePath,
    parseDocumentId,
    parseVaultUpdateId
} from "./domain";
import { remoteDocMeta } from "./sync-operations/remote-snapshot";
import type { SyncAttemptStatus } from "./sync-operations/scheduler";
import type { CursorSpan } from "./services/types/CursorSpan";
import { SyncSession, type DocumentSyncStatus } from "./sync-session";

export { SyncAttemptStatus } from "./sync-operations/scheduler";
export { DocumentSyncStatus } from "./sync-session";

export type NetworkConnectionStatus = ConnectionResult & {
    isWebSocketConnected: boolean;
};

export interface SyncClientOptions {
    fs: FileSystemOperations;
    persistence: MetadataPersistenceProvider;
    transport?: HttpTransport;
    webSocket?: WebSocketConstructor;
    clock?: SyncClock;
    logger?: Logger;
    historyLimit?: number;
}

export interface SyncedDocument extends RemoteDocMeta {
    documentId: DocumentId;
}

export class SyncClient {
    public readonly history: SyncHistoryView;
    public readonly onSettingsChanged;
    public readonly onSyncStateChanged;
    public readonly onSyncAttemptStatusChanged;
    public readonly onWebSocketStatusChanged;
    public readonly onRemoteCursorsUpdated;
    public readonly onTransferProgress;

    readonly #session: SyncSession;

    private constructor(
        store: ClientStore,
        public readonly logger: Logger,
        options: SyncClientOptions
    ) {
        const session = new SyncSession(store, logger, options);
        this.#session = session;
        this.history = historyView(session.history);

        this.onSettingsChanged = session.onSettingsChanged.source;
        this.onSyncStateChanged = store.onSyncStateChanged.source;
        this.onSyncAttemptStatusChanged =
            session.scheduler.onSyncAttemptStatusChanged.source;
        this.onWebSocketStatusChanged =
            session.webSocketManager.onWebSocketStatusChanged.source;
        this.onRemoteCursorsUpdated =
            session.cursorTracker.onRemoteCursorsUpdated.source;
        this.onTransferProgress = session.transfers.changed.source;
    }

    public get transferProgress(): TransferProgress | undefined {
        return this.#session.transfers.progress;
    }

    public get documentCount(): number {
        return this.#session.store.documentCount;
    }

    public get isWebSocketConnected(): boolean {
        return this.#session.webSocketManager.isWebSocketConnected;
    }

    public get lastFailure(): SyncFailure | undefined {
        return this.#session.scheduler.lastFailure;
    }

    public get syncAttemptStatus(): SyncAttemptStatus {
        return this.#session.scheduler.syncAttemptStatus;
    }

    public get isVaultBound(): boolean {
        return !isSyncStateEmpty(this.#session.store.state);
    }

    public get settings(): SyncSettings {
        return this.#session.store.settingsSnapshot();
    }

    public static async create({
        logger = new Logger(),
        ...options
    }: SyncClientOptions): Promise<SyncClient> {
        const store = await ClientStore.load(options.persistence, logger);

        return new SyncClient(store, logger, options);
    }

    public async start(): Promise<void> {
        return this.#session.start();
    }

    public async reset(): Promise<void> {
        return this.#session.reset();
    }

    public async setSettings(
        change: Partial<SyncSettings>,
        options?: { waitForSync?: boolean }
    ): Promise<void> {
        return this.#session.setSettings(change, options);
    }

    public async checkConnection(): Promise<NetworkConnectionStatus> {
        const result = await this.#session.service.checkConnection();

        return {
            ...result,
            isWebSocketConnected: this.isWebSocketConnected
        };
    }

    public requestSync(): void {
        this.#session.requestSync();
    }

    public syncLocallyUpdatedFiles(
        paths: readonly PathInput[] | ReadonlySet<PathInput>
    ): void {
        this.#session.assertNotDestroyed();

        if (!Array.isArray(paths) && !(paths instanceof Set)) {
            throw new TypeError("Expected an array or set of file paths.");
        }

        this.#session.scheduler.localFilesChanged(paths);
    }

    public updateLocalCursors(cursors: Record<PathInput, CursorSpan[]>): void {
        this.#session.assertNotDestroyed();
        this.#session.cursorTracker.sendLocalCursorsToServer(cursors);
    }

    public getDocumentSyncingStatus(input: PathInput): DocumentSyncStatus {
        return this.#session.documentStatus(input);
    }

    // Hosts with a live directory index can compare stable IDs and revisions
    // against the last committed checkpoint without reading storage again.
    public getPendingTransfers(
        files: readonly IndexedFile[],
        dirty?: PathInput
    ): PendingTransfers {
        return pendingTransfers(
            this.#session.store,
            files,
            dirty === undefined ? undefined : parseRelativePath(dirty),
            this.#session.scan
        );
    }

    public getSyncedDocument(
        path: PathInput,
        localId: string
    ): SyncedDocument | undefined {
        const { store } = this.#session;
        const id = store.findDocumentId(parseRelativePath(path));

        if (id === undefined || store.state.docs[id]?.localId !== localId) {
            return undefined;
        }

        const remote = store.state.remoteDocs[id];
        return remote === undefined
            ? undefined
            : { documentId: id, ...remoteDocMeta(remote) };
    }

    public async getTrash(before?: UpdateIdInput): Promise<TrashPage> {
        return this.#session.service.getTrash(
            before === undefined ? undefined : parseVaultUpdateId(before)
        );
    }

    public async restoreDeletedDocument(
        entry: DeletedDocument,
        path: PathInput = entry.path
    ): Promise<void> {
        return restoreDeleted(this.#session, entry, path);
    }

    public async getDocumentHistory(
        documentId: DocumentIdInput,
        pageSize: number,
        before?: UpdateIdInput
    ): Promise<HistoryVersion[]> {
        return this.#session.service.getDocumentHistory(
            parseDocumentId(documentId),
            pageSize,
            before === undefined ? undefined : parseVaultUpdateId(before)
        );
    }

    public async getDocumentVersionContent(
        version: DocumentVersion,
        signal?: AbortSignal
    ): Promise<Uint8Array> {
        return this.#session.service.getDocumentVersionContent(
            version,
            signal ? { signal } : {}
        );
    }

    public async restoreDocumentVersion(
        version: DocumentVersion,
        expectedContentVersion: UpdateIdInput
    ): Promise<void> {
        return restoreVersion(this.#session, version, expectedContentVersion);
    }

    public async waitUntilFinished(): Promise<void> {
        this.#session.assertNotDestroyed();
        await this.#session.scheduler.waitUntilFinished();
    }

    public async destroy(): Promise<void> {
        return this.#session.destroy();
    }
}
