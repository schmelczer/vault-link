import equal from "fast-deep-equal";
import { systemClock, type SyncClock } from "./services/clock";
import {
    ClientStore,
    isSyncStateEmpty,
    type DocumentId,
    type VaultUpdateId,
    type MetadataPersistenceProvider,
    type RelativePath,
    type RemoteDocMeta,
    type SyncSettings
} from "./persistence/store";
import type { FileSystemOperations } from "./file-operations/filesystem-operations";
import { Logger } from "./tracing/logger";
import { SyncHistory } from "./tracing/sync-history";
import { SyncService, type HttpTransport } from "./services/sync-service";
import {
    WebSocketManager,
    type WebSocketConstructor
} from "./services/websocket-manager";
import {
    pendingTransfers,
    type IndexedFile
} from "./sync-operations/pending-transfers";
import { CursorTracker } from "./sync-operations/cursor-tracker";
import type { DocumentVersionWithoutContent } from "./services/types/DocumentVersionWithoutContent";
import {
    Syncer,
    DocumentSyncStatus,
    type SyncAttemptStatus
} from "./sync-operations/syncer";
import { EventListeners } from "./utils/data-structures/event-listeners";
import type { CursorSpan } from "./services/types/CursorSpan";
import { Lock } from "./utils/data-structures/locks";
import { createClientId } from "./utils/create-client-id";

export {
    DocumentSyncStatus,
    SyncAttemptStatus
} from "./sync-operations/syncer";

export interface NetworkConnectionStatus {
    isSuccessful: boolean;
    serverMessage: string;
    isWebSocketConnected: boolean;
}

enum ClientPhase {
    CREATED = "created",
    STARTED = "started",
    DESTROYED = "destroyed"
}

export class SyncClient {
    public readonly onSettingsChanged = new EventListeners<
        [newSettings: SyncSettings, oldSettings: SyncSettings]
    >();

    private readonly lifecycle = new Lock();
    private destroying: Promise<void> | undefined;
    private phase = ClientPhase.CREATED;

    private readonly syncer: Syncer;
    private readonly cursorTracker: CursorTracker;

    private constructor(
        public readonly logger: Logger,
        public readonly history: SyncHistory,
        private readonly store: ClientStore,
        fs: FileSystemOperations,
        private readonly webSocketManager: WebSocketManager,
        private readonly service: SyncService,
        clock: SyncClock
    ) {
        this.syncer = new Syncer(
            store,
            service,
            fs,
            history,
            logger,
            {
                onServerConfigReady: (): void => {
                    webSocketManager.start();
                },
                onPathsChanged: (): void => {
                    this.cursorTracker.refresh();
                },
                onHistoryReset: (): void => {
                    this.cursorTracker.reset();
                }
            },
            clock
        );

        this.cursorTracker = new CursorTracker(
            store,
            webSocketManager,
            (path) => this.syncer.isPathDirty(path),
            clock
        );

        webSocketManager.onWebSocketStatusChanged.add(() => {
            this.requestSync();
        });

        webSocketManager.onRemoteVaultUpdateReceived.add((headEventId) => {
            this.syncer.remoteVaultChanged(headEventId);
        });
    }

    public get documentCount(): number {
        return this.store.documentCount;
    }

    public get isWebSocketConnected(): boolean {
        return this.webSocketManager.isWebSocketConnected;
    }

    public get syncAttemptStatus(): SyncAttemptStatus {
        return this.syncer.syncAttemptStatus;
    }

    public get onSyncStateChanged(): ClientStore["onSyncStateChanged"] {
        return this.store.onSyncStateChanged;
    }

    public get onSyncAttemptStatusChanged(): Syncer["onSyncAttemptStatusChanged"] {
        return this.syncer.onSyncAttemptStatusChanged;
    }

    public get onWebSocketStatusChanged(): WebSocketManager["onWebSocketStatusChanged"] {
        return this.webSocketManager.onWebSocketStatusChanged;
    }

    public get onRemoteCursorsUpdated(): CursorTracker["onRemoteCursorsUpdated"] {
        return this.cursorTracker.onRemoteCursorsUpdated;
    }

    public get isVaultBound(): boolean {
        return !isSyncStateEmpty(this.store.state);
    }

    public get settings(): SyncSettings {
        return this.store.settings;
    }

    private get running(): boolean {
        return (
            this.phase === ClientPhase.STARTED &&
            this.store.settings.isSyncEnabled
        );
    }

    public static async create({
        fs,
        persistence,
        fetch,
        transport,
        webSocket,
        clock = systemClock,
        logger = new Logger(),
        historyLimit
    }: {
        fs: FileSystemOperations;
        persistence: MetadataPersistenceProvider;
        fetch?: typeof globalThis.fetch;
        transport?: HttpTransport;
        webSocket?: WebSocketConstructor;
        clock?: SyncClock;
        logger?: Logger;
        historyLimit?: number;
    }): Promise<SyncClient> {
        const store = await ClientStore.load(persistence, logger);
        const deviceId = createClientId();
        const getSettings = (): SyncSettings => store.settings;

        const service = new SyncService(
            deviceId,
            getSettings,
            fetch,
            clock,
            transport
        );

        const websocket = new WebSocketManager(
            deviceId,
            logger,
            getSettings,
            webSocket,
            clock
        );
        const history = new SyncHistory(logger);

        if (historyLimit !== undefined) {
            history.maxHistoryEntryCount = historyLimit;
        }

        return new SyncClient(
            logger,
            history,
            store,
            fs,
            websocket,
            service,
            clock
        );
    }

    public async start(): Promise<void> {
        await this.lifecycle.withLock(() => {
            this.assertNotDestroyed();

            if (this.phase !== ClientPhase.CREATED) {
                throw new Error("SyncClient has already been started");
            }

            this.phase = ClientPhase.STARTED;
            this.resume();
        });

        // A pause must be able to cancel the first request while startup waits.
        await this.syncer.waitUntilFinished();
    }

    // Restart transports; never discard in-flight receipts.
    public async reset(): Promise<void> {
        await this.lifecycle.withLock(async () => {
            this.assertNotDestroyed();
            await this.pause();

            this.cursorTracker.reset();
            this.resume();
        });

        if (this.running) {
            await this.syncer.waitUntilFinished();
        }
    }

    public async setSettings(
        change: Partial<SyncSettings>,
        { waitForSync = true } = {}
    ): Promise<void> {
        const update = structuredClone(change);

        const { current, previous, syncRequested } =
            await this.lifecycle.withLock(async () => {
                this.assertNotDestroyed();

                const before = this.store.settings;
                const after = { ...before, ...update };
                const reconnect =
                    before.isSyncEnabled !== after.isSyncEnabled ||
                    before.remoteUri !== after.remoteUri ||
                    before.vaultName !== after.vaultName ||
                    before.token !== after.token;
                const rescan =
                    reconnect ||
                    before.maxFileSizeMB !== after.maxFileSizeMB ||
                    !equal(before.ignorePatterns, after.ignorePatterns);

                if (this.running && rescan) {
                    // Stop transfers planned under the previous file rules.
                    // Preserve the socket and validated config for a rescan.
                    await this.pause({ reconnect });
                }

                const saved = await this.store
                    .saveSettings(update)
                    .finally(() => {
                        // A failed save leaves the old settings in force.
                        if (rescan) {
                            this.resume();
                        }
                    });

                if (
                    before.syncIntervalMs !== after.syncIntervalMs ||
                    before.networkRetryIntervalMs !==
                        after.networkRetryIntervalMs
                ) {
                    this.syncer.reschedule();
                }

                if (
                    before.webSocketRetryIntervalMs !==
                    after.webSocketRetryIntervalMs
                ) {
                    this.webSocketManager.rescheduleReconnect();
                }

                return {
                    ...saved,
                    syncRequested: this.running && rescan
                };
            });

        await this.onSettingsChanged.triggerAsync(current, previous);

        if (waitForSync && syncRequested) {
            await this.syncer.waitUntilFinished();
        }
    }

    public async setSetting<K extends keyof SyncSettings>(
        key: K,
        value: SyncSettings[K]
    ): Promise<void> {
        await this.setSettings({ [key]: value });
    }

    // Applying new credentials already starts a config request. A standalone
    // connection test always probes the server, including while paused.
    public async checkConnection({
        useSession = false
    } = {}): Promise<NetworkConnectionStatus> {
        const result = await this.service.checkConnection(
            useSession && this.running ? this.syncer.configRequest : undefined
        );

        return {
            isSuccessful: result.isSuccessful,
            serverMessage: result.message,
            isWebSocketConnected: this.isWebSocketConnected
        };
    }

    public requestSync(): void {
        this.syncer.requestSync();
    }

    public async syncLocallyUpdatedFile(change: {
        oldPath?: RelativePath;
        relativePath: RelativePath;
    }): Promise<void> {
        this.assertNotDestroyed();
        this.syncer.localFileChanged(change.relativePath, change.oldPath);
    }

    public async updateLocalCursors(
        cursors: Record<RelativePath, CursorSpan[]>
    ): Promise<void> {
        this.assertNotDestroyed();
        this.cursorTracker.sendLocalCursorsToServer(cursors);
    }

    public getDocumentSyncingStatus(path: RelativePath): DocumentSyncStatus {
        this.assertNotDestroyed();
        return this.syncer.getDocumentSyncingStatus(path);
    }

    // Hosts with a live directory index can compare stable IDs and revisions
    // against the last committed checkpoint without reading storage again.
    public getPendingTransfers(
        files: readonly IndexedFile[],
        dirty?: RelativePath
    ): { uploads: RelativePath[]; downloads: RelativePath[] } {
        return pendingTransfers(this.store.state, files, dirty);
    }

    public getSyncedDocument(
        path: RelativePath,
        localId: string
    ): (RemoteDocMeta & { documentId: DocumentId }) | undefined {
        const id = this.store.findDocumentId(path);

        if (
            id === undefined ||
            this.store.state.docs[id]?.localId !== localId
        ) {
            return undefined;
        }

        const remote = this.store.state.remoteDocs[id];
        return remote === undefined ? undefined : { documentId: id, ...remote };
    }

    public async getDocumentHistory(
        documentId: DocumentId,
        pageSize: number,
        before?: VaultUpdateId
    ): Promise<DocumentVersionWithoutContent[]> {
        return this.service.getDocumentHistory(documentId, pageSize, before);
    }

    public async getDocumentVersionContent(
        version: Pick<
            DocumentVersionWithoutContent,
            "documentId" | "vaultUpdateId" | "stateTag"
        >,
        signal?: AbortSignal
    ): Promise<Uint8Array> {
        return this.service.getDocumentVersionContent(version, signal);
    }

    public async restoreDocumentVersion(
        version: DocumentVersionWithoutContent,
        expectedContentVersion: VaultUpdateId
    ): Promise<void> {
        const { state } = this.store;
        const { documentId } = version;
        const remote = state.remoteDocs[documentId];
        const baseStateTag = state.pendingStateTag ?? state.stateTag;

        if (
            remote === undefined ||
            baseStateTag === undefined ||
            remote.contentVersion !== expectedContentVersion ||
            this.getDocumentSyncingStatus(remote.path) !==
                DocumentSyncStatus.UP_TO_DATE
        ) {
            throw new Error(
                "Wait for the current file to sync before restoring a version."
            );
        }

        try {
            const bytes = await this.service.getDocumentVersionContent(version);
            const result = await this.service.putDocument(
                documentId,
                {
                    requestId: crypto.randomUUID(),
                    baseStateTag,
                    parentVersionId: remote.version,
                    path: remote.path
                },
                bytes
            );

            if (result.type !== "Accepted") {
                throw new Error(
                    "The file changed before this version could be restored. Review its latest history and try again."
                );
            }
        } finally {
            // Fetch the committed edit even if its acknowledgement was lost.
            this.requestSync();
        }
    }

    public async waitUntilFinished(): Promise<void> {
        this.assertNotDestroyed();
        await this.syncer.waitUntilFinished();
    }

    public async destroy(): Promise<void> {
        if (this.destroying) {
            return this.destroying;
        }

        this.phase = ClientPhase.DESTROYED;
        const stopped = this.syncer.pause();
        this.service.pause();

        this.destroying = this.lifecycle.withLock(async () => {
            try {
                this.webSocketManager.stop();
                await stopped;
            } finally {
                this.cursorTracker.reset();
            }
        });

        return this.destroying;
    }

    private assertNotDestroyed(): void {
        if (this.phase === ClientPhase.DESTROYED) {
            throw new Error("SyncClient has been destroyed");
        }
    }

    private resume(): void {
        if (this.running) {
            this.service.resume();
            this.syncer.resume();
        }
    }

    private async pause({ reconnect = true } = {}): Promise<void> {
        const stopped = this.syncer.pause();
        this.service.pause();

        if (reconnect) {
            this.service.resetConfig();
            this.webSocketManager.stop();
        }

        await stopped;
    }
}
