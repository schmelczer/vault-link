import {
    checkIntegrity,
    type IntegrityReport
} from "./sync-operations/diagnostics";
import {
    restoreCopy,
    type RecoveryEntry
} from "./file-operations/recovery-bin";
import { SyncError, type SyncFailure } from "./errors/errors";
import {
    ClientStore,
    type MetadataPersistenceProvider
} from "./persistence/store";
import {
    isSyncStateEmpty,
    requireCheckpoint,
    type RemoteDocMeta
} from "./persistence/state";
import type { SyncSettings } from "./persistence/settings";
import {
    FileKind,
    type FileSystemOperations
} from "./file-operations/filesystem-operations";
import { inspectFile } from "./file-operations/streams";
import { Logger } from "./tracing/logger";
import type { SyncHistory } from "./tracing/sync-history";
import type {
    ConnectionResult,
    DocumentVersion,
    HistoryVersion,
    DeletedDocument,
    TrashPage,
    HttpTransport
} from "./services/sync-service";
import type { WebSocketManager } from "./services/websocket-manager";
import {
    pendingTransfers,
    type IndexedFile
} from "./sync-operations/pending-transfers";
import {
    previewFirstSync,
    type FirstSyncPreview
} from "./sync-operations/preview";
import type {
    TransferTracker,
    TransferProgress
} from "./sync-operations/transfer-progress";
import { validatePath } from "./file-operations/local-paths";
import {
    parseRecoveryId,
    type RecoveryIdInput,
    type DocumentIdInput,
    type PathInput,
    type UpdateIdInput,
    parseRequestId,
    type DocumentId,
    parseRelativePath,
    parseDocumentId,
    parseVaultUpdateId,
    type RelativePath
} from "./domain";
import { remoteDocMeta } from "./sync-operations/manifest";
import type { CursorTracker } from "./sync-operations/cursor-tracker";
import type {
    SyncScheduler,
    SyncAttemptStatus
} from "./sync-operations/scheduler";
import type { EventListeners } from "./utils/data-structures/event-listeners";
import type { CursorSpan } from "./services/types/CursorSpan";
import { toHashedSnapshot } from "./utils/content-utils";
import { SyncSession, type SessionOptions } from "./sync-session";

export { SyncAttemptStatus } from "./sync-operations/scheduler";

export enum DocumentSyncStatus {
    UP_TO_DATE = "UP_TO_DATE",
    SYNCING = "SYNCING",
    AWAITING_CONFIRMATION = "AWAITING_CONFIRMATION",
    EXCLUDED = "EXCLUDED",
    SYNCING_IS_DISABLED = "SYNCING_IS_DISABLED"
}

export type NetworkConnectionStatus = ConnectionResult & {
    isWebSocketConnected: boolean;
};

interface SyncClientOptions extends SessionOptions {
    persistence: MetadataPersistenceProvider;
    logger?: Logger;
}

export class SyncClient {
    public readonly history: SyncHistory;
    public readonly onSettingsChanged: EventListeners<
        [newSettings: SyncSettings, oldSettings: SyncSettings]
    >;

    private readonly session: SyncSession;
    private readonly fs: FileSystemOperations;
    private readonly transport: HttpTransport | undefined;
    private readonly metadataPath: RelativePath | undefined;

    private constructor(
        private readonly store: ClientStore,
        public readonly logger: Logger,
        options: SyncClientOptions
    ) {
        this.fs = options.fs;
        const { vaultRelativePath } = options.persistence;
        this.metadataPath =
            vaultRelativePath === undefined
                ? undefined
                : parseRelativePath(vaultRelativePath);
        this.transport = options.transport;

        this.session = new SyncSession(store, logger, options);
        this.history = this.session.history;
        this.onSettingsChanged = this.session.onSettingsChanged;
    }

    public get transferProgress(): TransferProgress | undefined {
        return this.session.transfers.progress;
    }

    public get onTransferProgress(): TransferTracker["changed"] {
        return this.session.transfers.changed;
    }

    public get documentCount(): number {
        return this.store.documentCount;
    }

    public get isWebSocketConnected(): boolean {
        return this.session.webSocketManager.isWebSocketConnected;
    }

    public get lastFailure(): SyncFailure | undefined {
        return this.session.scheduler.lastFailure;
    }

    public get syncAttemptStatus(): SyncAttemptStatus {
        return this.session.scheduler.syncAttemptStatus;
    }

    public get onSyncStateChanged(): ClientStore["onSyncStateChanged"] {
        return this.store.onSyncStateChanged;
    }

    public get onSyncAttemptStatusChanged(): SyncScheduler["onSyncAttemptStatusChanged"] {
        return this.session.scheduler.onSyncAttemptStatusChanged;
    }

    public get onWebSocketStatusChanged(): WebSocketManager["onWebSocketStatusChanged"] {
        return this.session.webSocketManager.onWebSocketStatusChanged;
    }

    public get onRemoteCursorsUpdated(): CursorTracker["onRemoteCursorsUpdated"] {
        return this.session.cursorTracker.onRemoteCursorsUpdated;
    }

    public get isVaultBound(): boolean {
        return !isSyncStateEmpty(this.store.state);
    }

    public get settings(): SyncSettings {
        return this.store.settingsSnapshot();
    }

    public static async create({
        logger = new Logger(),
        ...options
    }: SyncClientOptions): Promise<SyncClient> {
        const store = await ClientStore.load(options.persistence, logger);

        return new SyncClient(store, logger, options);
    }

    public async start(): Promise<void> {
        return this.session.start();
    }

    public async reset(): Promise<void> {
        return this.session.reset();
    }

    public async setSettings(
        change: Partial<SyncSettings>,
        options?: { waitForSync?: boolean }
    ): Promise<void> {
        return this.session.setSettings(change, options);
    }

    // Applying new credentials already starts a config request. A standalone
    // connection test always probes the server, including while paused.
    public async checkConnection({
        useSession = false
    } = {}): Promise<NetworkConnectionStatus> {
        const result = await this.session.service.checkConnection({
            useSession: useSession && this.session.running
        });

        return {
            ...result,
            isWebSocketConnected: this.isWebSocketConnected
        };
    }

    public async previewFirstSync(
        connection: Partial<
            Pick<SyncSettings, "remoteUri" | "vaultName" | "token">
        > = {},
        signal?: AbortSignal
    ): Promise<FirstSyncPreview> {
        this.session.assertNotDestroyed();
        if (this.isVaultBound || this.settings.isSyncEnabled) {
            throw new Error(
                "First-sync preview is only available before enabling sync."
            );
        }

        return previewFirstSync({
            fs: this.fs,
            settings: { ...this.settings, ...connection },
            ...(this.transport && { transport: this.transport }),
            ...(this.metadataPath !== undefined && {
                metadataPath: this.metadataPath
            }),
            ...(signal && { signal })
        });
    }

    public async checkIntegrity(
        signal?: AbortSignal
    ): Promise<IntegrityReport> {
        this.session.assertNotDestroyed();

        return checkIntegrity(
            this.store,
            this.fs,
            this.transport,
            signal,
            this.metadataPath
        );
    }

    public async recoveryEntries(): Promise<RecoveryEntry[]> {
        this.session.assertNotDestroyed();
        const entries = (await this.fs.recovery?.list()) ?? [];

        return entries.sort((a, b) => b.timestamp - a.timestamp);
    }

    public async restoreRecoveryCopy(
        id: RecoveryIdInput
    ): Promise<RelativePath> {
        this.session.assertNotDestroyed();
        const path = await restoreCopy(this.fs, parseRecoveryId(id));
        this.syncLocallyUpdatedFiles([path]);

        return path;
    }

    public requestSync(): void {
        this.session.requestSync();
    }

    public syncLocallyUpdatedFiles(
        paths: readonly PathInput[] | ReadonlySet<PathInput>
    ): void {
        this.session.assertNotDestroyed();

        if (!Array.isArray(paths) && !(paths instanceof Set)) {
            throw new TypeError("Expected an array or set of file paths.");
        }

        this.session.scheduler.localFilesChanged(paths);
    }

    public updateLocalCursors(cursors: Record<PathInput, CursorSpan[]>): void {
        this.session.assertNotDestroyed();
        this.session.cursorTracker.sendLocalCursorsToServer(cursors);
    }

    public getDocumentSyncingStatus(input: PathInput): DocumentSyncStatus {
        this.session.assertNotDestroyed();

        if (!this.store.settings.isSyncEnabled) {
            return DocumentSyncStatus.SYNCING_IS_DISABLED;
        }

        const path = parseRelativePath(input);
        const id = this.store.findDocumentId(path);
        if (
            this.store.files.isIgnored(path) ||
            this.session.scan?.excludesPath(path) === true ||
            (id !== undefined && this.session.scan?.documents.has(id) === true)
        ) {
            return DocumentSyncStatus.EXCLUDED;
        }

        if (id === undefined || !this.session.isDocumentUpToDate(path)) {
            return DocumentSyncStatus.SYNCING;
        }

        // A reverted local change can match the last snapshot while its
        // original request can still arrive. Keep this distinct from an upload.
        return (this.store.state.docs[id]?.unconfirmed?.length ?? 0) > 0
            ? DocumentSyncStatus.AWAITING_CONFIRMATION
            : DocumentSyncStatus.UP_TO_DATE;
    }

    // Hosts with a live directory index can compare stable IDs and revisions
    // against the last committed checkpoint without reading storage again.
    public getPendingTransfers(
        files: readonly IndexedFile[],
        dirty?: PathInput
    ): { uploads: RelativePath[]; downloads: RelativePath[] } {
        return pendingTransfers(
            this.store,
            files,
            dirty === undefined ? undefined : parseRelativePath(dirty),
            this.session.scan
        );
    }

    public getSyncedDocument(
        path: PathInput,
        localId: string
    ): (RemoteDocMeta & { documentId: DocumentId }) | undefined {
        const id = this.store.findDocumentId(parseRelativePath(path));

        if (
            id === undefined ||
            this.store.state.docs[id]?.localId !== localId
        ) {
            return undefined;
        }

        const remote = this.store.state.remoteDocs[id];
        return remote === undefined
            ? undefined
            : { documentId: id, ...remoteDocMeta(remote) };
    }

    public async getTrash(before?: UpdateIdInput): Promise<TrashPage> {
        return this.session.service.getTrash(
            before === undefined ? undefined : parseVaultUpdateId(before)
        );
    }

    public async restoreDeletedDocument(
        entry: DeletedDocument,
        path: PathInput = entry.path
    ): Promise<void> {
        validatePath(path);

        try {
            const result = await this.session.service.putDocument(
                parseDocumentId(crypto.randomUUID()),
                {
                    requestId: parseRequestId(crypto.randomUUID()),
                    parentVersionId: null,
                    path: parseRelativePath(path),
                    baseStateTag: entry.stateTag,
                    restoreFrom: entry.deletedVersion
                }
            );

            if (result.type !== "Accepted") {
                throw new SyncError(
                    "The destination is taken or this deletion is no longer available. Choose another path or refresh the list.",
                    {
                        kind: "conflict",
                        action: "chooseRestorePath",
                        retry: "manual",
                        path
                    }
                );
            }
        } finally {
            // A lost reply may still have created the restored copy.
            this.requestSync();
        }
    }

    public async getDocumentHistory(
        documentId: DocumentIdInput,
        pageSize: number,
        before?: UpdateIdInput
    ): Promise<HistoryVersion[]> {
        return this.session.service.getDocumentHistory(
            parseDocumentId(documentId),
            pageSize,
            before === undefined ? undefined : parseVaultUpdateId(before)
        );
    }

    public async getDocumentVersionContent(
        version: DocumentVersion,
        signal?: AbortSignal
    ): Promise<Uint8Array> {
        return this.session.service.getDocumentVersionContent(
            version,
            signal ? { signal } : {}
        );
    }

    public async restoreDocumentVersion(
        version: DocumentVersion & { contentSize: number },
        expectedContentVersion: UpdateIdInput
    ): Promise<void> {
        const documentId = parseDocumentId(version.documentId);
        const contentVersion = parseVaultUpdateId(expectedContentVersion);

        if (this.store.files.isOversized(version.contentSize)) {
            throw new SyncError(
                "The version exceeds the configured file size limit.",
                {
                    kind: "storage",
                    action: "raiseFileLimit",
                    retry: "manual",
                    sizeBytes: version.contentSize,
                    limitBytes: this.store.files.maxFileBytes
                }
            );
        }

        const { session } = this.session.service;
        const waitForSync = (): SyncError =>
            new SyncError(
                "Wait for the current file to sync before restoring a version.",
                {
                    kind: "conflict",
                    action: "syncBeforeRestore",
                    retry: "manual"
                }
            );

        // The immutable row changes on a rename, a new version or a history reset.
        const target = this.store.state.remoteDocs[documentId];

        const requireSyncedTarget = (): RemoteDocMeta => {
            const current = this.store.state.remoteDocs[documentId];

            if (
                !current ||
                current !== target ||
                current.contentVersion !== contentVersion ||
                this.store.findDocumentId(current.path) !== documentId ||
                this.getDocumentSyncingStatus(current.path) !==
                    DocumentSyncStatus.UP_TO_DATE
            ) {
                throw waitForSync();
            }

            session.throwIfAborted();
            return current;
        };

        requireSyncedTarget();
        const { stateTag: baseStateTag } = requireCheckpoint(this.store.state);

        try {
            const content =
                await this.session.service.getDocumentVersionContent(version);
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
                throw waitForSync();
            }

            const result = await this.session.service.putDocument(
                documentId,
                {
                    requestId: parseRequestId(crypto.randomUUID()),
                    baseStateTag,
                    parentVersionId: remote.version,
                    path: remote.path
                },
                file
            );

            if (result.type !== "Accepted") {
                throw new SyncError(
                    "The file changed before this version could be restored. Review its latest history and try again.",
                    {
                        kind: "conflict",
                        action: "reviewHistory",
                        retry: "manual",
                        path
                    }
                );
            }
        } finally {
            // Fetch the committed edit even if its acknowledgement was lost.
            this.requestSync();
        }
    }

    public async waitUntilFinished(): Promise<void> {
        this.session.assertNotDestroyed();
        await this.session.scheduler.waitUntilFinished();
    }

    public async destroy(): Promise<void> {
        return this.session.destroy();
    }
}
