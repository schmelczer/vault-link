import { PermanentSyncError } from "./errors/errors";
import type { SyncClock } from "./services/clock";
import {
    ClientStore,
    type MetadataPersistenceProvider
} from "./persistence/store";
import {
    isSyncStateEmpty,
    requireCheckpoint,
    type DocumentId,
    type VaultUpdateId,
    type RelativePath,
    type RemoteDocMeta
} from "./persistence/state";
import { settingsEffects, type SyncSettings } from "./persistence/settings";
import {
    FileKind,
    type FileSystemOperations
} from "./file-operations/filesystem-operations";
import { inspectFile } from "./file-operations/streams";
import { Logger } from "./tracing/logger";
import { SyncHistory } from "./tracing/sync-history";
import {
    SyncService,
    type DocumentVersion,
    type HttpTransport
} from "./services/sync-service";
import {
    WebSocketManager,
    type WebSocketConstructor
} from "./services/websocket-manager";
import {
    pendingTransfers,
    type IndexedFile
} from "./sync-operations/pending-transfers";
import type { SyncContext } from "./sync-operations/reconcile";
import type { ScanExclusions } from "./sync-operations/manifest";
import { CursorTracker } from "./sync-operations/cursor-tracker";
import type { DocumentVersionWithoutContent } from "./services/types/DocumentVersionWithoutContent";
import {
    SyncScheduler,
    type SyncAttemptStatus
} from "./sync-operations/scheduler";
import { EventListeners } from "./utils/data-structures/event-listeners";
import type { CursorSpan } from "./services/types/CursorSpan";
import { Lock } from "./utils/data-structures/locks";
import { toHashedSnapshot } from "./utils/content-utils";
import { createClientId } from "./utils/create-client-id";

export { SyncAttemptStatus } from "./sync-operations/scheduler";

export enum DocumentSyncStatus {
    UP_TO_DATE = "UP_TO_DATE",
    SYNCING = "SYNCING",
    SYNCING_IS_DISABLED = "SYNCING_IS_DISABLED"
}

export interface NetworkConnectionStatus {
    isSuccessful: boolean;
    serverMessage: string;
    isWebSocketConnected: boolean;
}

interface SyncClientOptions {
    fs: FileSystemOperations;
    persistence: MetadataPersistenceProvider;
    transport?: HttpTransport;
    webSocket?: WebSocketConstructor;
    clock?: SyncClock;
    logger?: Logger;
    historyLimit?: number;
}

enum ClientPhase {
    CREATED = "created",
    STARTED = "started",
    DESTROYED = "destroyed"
}

export class SyncClient {
    public readonly history: SyncHistory;
    public readonly onSettingsChanged = new EventListeners<
        [newSettings: SyncSettings, oldSettings: SyncSettings]
    >();

    private readonly lifecycle = new Lock();
    private destroying: Promise<void> | undefined;
    private phase = ClientPhase.CREATED;

    private exclusions: ScanExclusions | undefined;
    private readonly fs: FileSystemOperations;
    private readonly service: SyncService;
    private readonly webSocketManager: WebSocketManager;
    private readonly scheduler: SyncScheduler;
    private readonly cursorTracker: CursorTracker;

    private constructor(
        private readonly store: ClientStore,
        public readonly logger: Logger,
        { fs, transport, webSocket, clock, historyLimit }: SyncClientOptions
    ) {
        this.fs = fs;
        this.history = new SyncHistory(logger, historyLimit);

        const deviceId = createClientId();

        // Persisted settings can bypass setSettings. Check them on first use
        // so a client can still open and repair an invalid configuration.
        let validatedUri: string | undefined = undefined;

        const getSettings = (): SyncSettings => {
            const { settings } = store;

            if (settings.remoteUri !== validatedUri) {
                SyncClient.validateServerUrl(settings.remoteUri);
                validatedUri = settings.remoteUri;
            }

            return settings;
        };

        this.service = new SyncService(deviceId, getSettings, transport, clock);
        this.webSocketManager = new WebSocketManager(
            deviceId,
            logger,
            getSettings,
            webSocket,
            clock
        );

        this.scheduler = new SyncScheduler(
            {
                startAttempt: this.startAttempt.bind(this),
                onFailure: (error): void => {
                    this.service.resetConfig();
                    logger.error(`Sync paused for retry: ${String(error)}`);
                },
                interval: (failed): number | undefined =>
                    failed
                        ? store.settings.networkRetryIntervalMs
                        : store.settings.syncIntervalMs,
                onPathsChanged: (): void => {
                    this.cursorTracker.refresh();
                }
            },
            clock
        );

        this.cursorTracker = new CursorTracker(
            store,
            this.webSocketManager,
            (path) => this.scheduler.isPathDirty(path),
            this.isDocumentExcluded.bind(this),
            clock
        );

        this.webSocketManager.onWebSocketStatusChanged.add((connected) => {
            if (connected) {
                // A restored history can have an equal or lower head.
                this.requestSync();
            } else {
                // A restarted server may have changed its API or merge policy.
                this.service.resetConfig();
            }
        });

        this.webSocketManager.onRemoteVaultUpdateReceived.add((headEventId) => {
            const current = store.state.headEventId;

            if (current === undefined || headEventId > current) {
                this.requestSync();
            }
        });
    }

    public get documentCount(): number {
        return this.store.documentCount;
    }

    public get isWebSocketConnected(): boolean {
        return this.webSocketManager.isWebSocketConnected;
    }

    public get syncAttemptStatus(): SyncAttemptStatus {
        return this.scheduler.syncAttemptStatus;
    }

    public get onSyncStateChanged(): ClientStore["onSyncStateChanged"] {
        return this.store.onSyncStateChanged;
    }

    public get onSyncAttemptStatusChanged(): SyncScheduler["onSyncAttemptStatusChanged"] {
        return this.scheduler.onSyncAttemptStatusChanged;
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
        return this.store.settingsSnapshot();
    }

    private get running(): boolean {
        return (
            this.phase === ClientPhase.STARTED &&
            this.store.settings.isSyncEnabled
        );
    }

    public static validateServerUrl(value: string): void {
        const url = URL.parse(value);

        if (
            !/^https?:\/\/[^/\s]/iu.test(value) ||
            /[?#\\\p{Cc}]/u.test(value) ||
            url === null ||
            url.hostname === "" ||
            url.username ||
            url.password
        ) {
            throw new PermanentSyncError(
                "Enter an HTTP or HTTPS server URL without credentials, a query or a fragment."
            );
        }
    }

    public static async create({
        logger = new Logger(),
        ...options
    }: SyncClientOptions): Promise<SyncClient> {
        const store = await ClientStore.load(options.persistence, logger);

        return new SyncClient(store, logger, options);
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
        await this.scheduler.waitUntilFinished();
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
            await this.scheduler.waitUntilFinished();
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

                if ("remoteUri" in update || update.isSyncEnabled === true) {
                    SyncClient.validateServerUrl(after.remoteUri);
                }

                const { reconnect, rescan, rescheduleSync, rescheduleSocket } =
                    settingsEffects(before, after);

                if (this.running && rescan) {
                    // Stop transfers planned under the previous file rules.
                    // Preserve the socket and validated config for a rescan.
                    await this.pause({ reconnect });
                }

                const saved = await this.store
                    .saveSettings(after)
                    .finally(() => {
                        // A failed save leaves the old settings in force.
                        if (rescan) {
                            this.resume();
                        }
                    });

                if (rescheduleSync) {
                    this.scheduler.reschedule();
                }

                if (rescheduleSocket) {
                    this.webSocketManager.rescheduleReconnect();
                }

                return {
                    ...saved,
                    syncRequested: this.running && rescan
                };
            });

        await this.onSettingsChanged.triggerAsync(current, previous);

        if (waitForSync && syncRequested) {
            await this.scheduler.waitUntilFinished();
        }
    }

    // Applying new credentials already starts a config request. A standalone
    // connection test always probes the server, including while paused.
    public async checkConnection({
        useSession = false
    } = {}): Promise<NetworkConnectionStatus> {
        const result = await this.service.checkConnection({
            useSession: useSession && this.running
        });

        return {
            isSuccessful: result.isSuccessful,
            serverMessage: result.message,
            isWebSocketConnected: this.isWebSocketConnected
        };
    }

    public requestSync(): void {
        this.scheduler.requestSync();
    }

    public syncLocallyUpdatedFiles(
        paths: readonly RelativePath[] | ReadonlySet<RelativePath>
    ): void {
        this.assertNotDestroyed();

        if (!Array.isArray(paths) && !(paths instanceof Set)) {
            throw new TypeError("Expected an array or set of file paths.");
        }

        this.scheduler.localFilesChanged(paths);
    }

    public updateLocalCursors(
        cursors: Record<RelativePath, CursorSpan[]>
    ): void {
        this.assertNotDestroyed();
        this.cursorTracker.sendLocalCursorsToServer(cursors);
    }

    public getDocumentSyncingStatus(path: RelativePath): DocumentSyncStatus {
        this.assertNotDestroyed();

        if (!this.store.settings.isSyncEnabled) {
            return DocumentSyncStatus.SYNCING_IS_DISABLED;
        }

        return this.isDocumentUpToDate(path)
            ? DocumentSyncStatus.UP_TO_DATE
            : DocumentSyncStatus.SYNCING;
    }

    // Hosts with a live directory index can compare stable IDs and revisions
    // against the last committed checkpoint without reading storage again.
    public getPendingTransfers(
        files: readonly IndexedFile[],
        dirty?: RelativePath
    ): { uploads: RelativePath[]; downloads: RelativePath[] } {
        return pendingTransfers(this.store, files, dirty, this.exclusions);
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
        version: DocumentVersion,
        signal?: AbortSignal
    ): Promise<Uint8Array> {
        return this.service.getDocumentVersionContent(version, { signal });
    }

    public async restoreDocumentVersion(
        version: DocumentVersionWithoutContent,
        expectedContentVersion: VaultUpdateId
    ): Promise<void> {
        const { documentId } = version;
        const { session } = this.service;
        const waitForSync =
            "Wait for the current file to sync before restoring a version.";

        // The immutable row changes on a rename, a new version or a history reset.
        const target = this.store.state.remoteDocs[documentId];

        const requireSyncedTarget = (): RemoteDocMeta => {
            const current = this.store.state.remoteDocs[documentId];

            if (
                !current ||
                current !== target ||
                current.contentVersion !== expectedContentVersion ||
                this.store.findDocumentId(current.path) !== documentId ||
                this.getDocumentSyncingStatus(current.path) !==
                    DocumentSyncStatus.UP_TO_DATE
            ) {
                throw new Error(waitForSync);
            }

            session.throwIfAborted();
            return current;
        };

        requireSyncedTarget();
        const { stateTag: baseStateTag } = requireCheckpoint(this.store.state);

        try {
            const content =
                await this.service.getDocumentVersionContent(version);
            const file = await toHashedSnapshot({ content });

            // A watcher may still be queued after a local edit or replacement.
            const { path, contentSize } = requireSyncedTarget();
            const doc = this.store.state.docs[documentId];
            const info = await this.fs.stat(path);
            const unchanged =
                doc !== undefined &&
                info?.kind === FileKind.File &&
                info.localId === doc.localId &&
                info.size === contentSize &&
                (await inspectFile(this.fs, path))?.hash === doc.observedHash;

            const remote = requireSyncedTarget();
            if (!unchanged) {
                this.syncLocallyUpdatedFiles([path]);
                throw new Error(waitForSync);
            }

            const result = await this.service.putDocument(
                documentId,
                {
                    requestId: crypto.randomUUID(),
                    baseStateTag,
                    parentVersionId: remote.version,
                    path: remote.path
                },
                file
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
        await this.scheduler.waitUntilFinished();
    }

    public async destroy(): Promise<void> {
        if (this.destroying) {
            return this.destroying;
        }

        this.phase = ClientPhase.DESTROYED;
        const stopped = this.scheduler.pause();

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

    private async startAttempt(signal: AbortSignal): Promise<SyncContext> {
        const { mergeableFileExtensions } = await this.service.getConfig();

        signal.throwIfAborted();
        this.webSocketManager.start();

        return {
            fs: this.fs,
            store: this.store,
            service: this.service,
            history: this.history,
            signal,
            mergeableFileExtensions,
            onScan: (exclusions): void => {
                this.exclusions = exclusions;
            },
            onHistoryReset: (): void => {
                this.logger.warn(
                    "Server history changed (backup restored). Resetting sync metadata and reconciling against the latest snapshot."
                );
                this.exclusions = undefined;
                this.cursorTracker.resetHistory();
            }
        };
    }

    private isDocumentExcluded(id: DocumentId, path: RelativePath): boolean {
        // Wait for the scan to check blocked paths and file sizes.
        return (
            this.exclusions === undefined ||
            this.exclusions.documents.has(id) ||
            this.exclusions.excludesPath(path)
        );
    }

    private isDocumentUpToDate(path: RelativePath): boolean {
        const { state } = this.store;
        const id = this.store.findDocumentId(path);

        if (
            id === undefined ||
            state.headEventId === undefined ||
            state.pendingStateTag !== undefined ||
            this.isDocumentExcluded(id, path) ||
            this.scheduler.isPathDirty(path)
        ) {
            return false;
        }

        const doc = state.docs[id];
        const remote = state.remoteDocs[id];

        return (
            doc?.path === path &&
            remote?.path === path &&
            doc.baseVersion === remote.version &&
            doc.baseContent?.version === remote.contentVersion &&
            doc.observedHash !== undefined &&
            doc.observedHash === doc.baseContent.hash &&
            state.inFlight?.[id] === undefined
        );
    }

    private assertNotDestroyed(): void {
        if (this.phase === ClientPhase.DESTROYED) {
            throw new Error("SyncClient has been destroyed");
        }
    }

    private resume(): void {
        this.exclusions = undefined;

        // A settings rescan can keep the socket open. Withdraw selections
        // from the old policy even if fetching the new snapshot stalls.
        if (this.isWebSocketConnected) {
            this.cursorTracker.refresh();
        }

        if (this.running) {
            const session = new AbortController();
            this.service.session = session.signal;
            this.scheduler.resume(session);
        }
    }

    private async pause({ reconnect = true } = {}): Promise<void> {
        const stopped = this.scheduler.pause();

        if (reconnect) {
            this.service.resetConfig();
            this.webSocketManager.stop();
        }

        await stopped;
    }
}
