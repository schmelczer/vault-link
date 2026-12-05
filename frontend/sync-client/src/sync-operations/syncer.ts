import { SyncEventType } from "../services/protocol-types";
import { LocalEventType } from "./local-events";
import { FileKind } from "../file-operations/filesystem-operations";
import { UploadQueue } from "./upload-queue";
import {
    RemoteHistoryReader,
    type RemoteApplicationOptions
} from "./remote-changes";
import {
    LocalEventJournal,
    type LocalEventStorage
} from "./local-event-journal";
import { SyncScheduler } from "./sync-scheduler";
import { ContentSync, selectContentHead } from "./content-sync";
import type { SyncHistory } from "../tracing/sync-history";
import { v4 as uuid } from "uuid";
import type {
    Database,
    DocumentId,
    RelativePath
} from "../persistence/database";
import { createEmptyDatabase } from "../persistence/database";
import type {
    FilePlanExecutor,
    PlannedContentWrite
} from "../file-operations/file-plan-executor";
import type { Settings } from "../persistence/settings";
import type { SyncService } from "../services/sync-service";
import type { ServerConfig } from "../services/server-config";
import type { WebSocketManager } from "../services/websocket-manager";
import type { FileManifest } from "../services/types/FileManifest";
import type { VaultSnapshot } from "../services/types/VaultSnapshot";
import type { Logger } from "../tracing/logger";
import { EventListeners } from "../utils/data-structures/event-listeners";
import { LocalFileScanner } from "./scan";
import {
    reconcileFileManifest,
    buildUploadManifest,
    resolvePaths,
    haveSameEntries,
    validateFileManifest
} from "./file-manifest";
import { isInternalPath } from "../utils/portable-path";
import type { FixedSizeDocumentCache } from "../utils/data-structures/fix-sized-cache";
import {
    LocalChangesDuringReconciliation,
    PermanentSyncError,
    SyncResetError,
    ServerHistoryChangedError
} from "../errors/errors";

export class Syncer {
    public readonly onReadyForEvents = new EventListeners<() => void>();
    public readonly onServerHistoryChanged = new EventListeners<() => void>();
    public readonly onRemainingOperationsCountChanged = new EventListeners<
        (count: number) => unknown
    >();

    private readonly content: ContentSync;
    private readonly uploads: UploadQueue;
    private readonly scheduler: SyncScheduler;
    private readonly localEvents: LocalEventJournal;
    private readonly scanner: LocalFileScanner;
    private readonly remoteHistory: RemoteHistoryReader;
    private ignoredFiles = new Set<RelativePath>();
    private hasScanned = false;

    public constructor(
        private readonly logger: Logger,
        private readonly database: Database,
        private readonly settings: Settings,
        private readonly service: SyncService,
        websocket: WebSocketManager,
        private readonly files: FilePlanExecutor,
        private readonly serverConfig: ServerConfig,
        private readonly history: SyncHistory,
        private readonly contentCache: FixedSizeDocumentCache,
        localEvents: LocalEventJournal | LocalEventStorage = {
            entries: [],
            save: async () => undefined
        }
    ) {
        this.scheduler = new SyncScheduler(
            settings,
            async () => this.synchronize(),
            (count) => {
                this.onRemainingOperationsCountChanged.trigger(count);
            },
            () => this.database.state.pending !== undefined
        );
        this.content = new ContentSync(
            database,
            settings,
            service,
            files,
            serverConfig,
            contentCache
        );
        this.localEvents =
            localEvents instanceof LocalEventJournal
                ? localEvents
                : new LocalEventJournal(
                      async () => files.readWorkingIdentityState(),
                      () => {
                          this.requestSync();
                      },
                      localEvents
                  );
        this.scanner = new LocalFileScanner(
            database,
            this.localEvents,
            files,
            settings
        );
        this.remoteHistory = new RemoteHistoryReader(database, service);

        this.uploads = new UploadQueue(
            database,
            settings,
            service,
            files,
            this.content,
            history,
            async (manifest, options) =>
                this.applyRemoteChanges(manifest, options),
            this.localEvents
        );
        // Failed upgrades and lost transports still need HTTP catchup,
        // including when the optional polling interval is disabled.
        websocket.onWebSocketStatusChanged.add(() => {
            this.requestSync();
        });
        websocket.onRemoteVaultUpdateReceived.add(async () => {
            this.requestSync();
        });
    }

    /** @deprecated Compatibility for callers inspecting the old journal property. */
    public get localChanges(): LocalEventJournal {
        return this.localEvents;
    }

    public get isFirstSyncComplete(): boolean {
        return this.database.state.lastSeenUpdateId !== undefined;
    }

    public get hasPendingLocalEvents(): boolean {
        return this.localEvents.entries.length > 0;
    }

    /** @deprecated Use hasPendingLocalEvents. */
    public get hasLocalChanges(): boolean {
        return this.hasPendingLocalEvents;
    }

    public get isBusy(): boolean {
        return (
            this.scheduler.isBusy || this.database.state.pending !== undefined
        );
    }

    public isDocumentUpToDate(path: RelativePath): boolean {
        if (
            this.database.state.lastSeenUpdateId === undefined ||
            !this.hasScanned ||
            this.localEvents.pendingPaths.has(path) ||
            this.ignoredFiles.has(path) ||
            this.settings.isIgnored(path)
        ) {
            return false;
        }

        const id = this.database.findDocumentId(path);
        if (id === undefined) {
            return false;
        }

        const document = this.database.state.documents[id];
        if (
            document?.observedHash === undefined ||
            !document.base ||
            document.observedHash !== document.base.hash ||
            this.database.state.parentFileManifest.entries[id] !== path
        ) {
            return false;
        }

        const { remote } = document;
        if (
            remote &&
            remote.vaultUpdateId > (document.base.vaultUpdateId ?? 0)
        ) {
            return false;
        }

        const { pending } = this.database.state;
        if (
            pending?.type === SyncEventType.Content &&
            pending.documentId === id
        ) {
            return false;
        }

        if (
            pending?.type === SyncEventType.FileManifest &&
            pending.request.entries[id] !==
                this.database.state.parentFileManifest.entries[id]
        ) {
            return false;
        }

        return true;
    }

    public start(): void {
        this.hasScanned = false;
        this.scheduler.start();
    }

    public async stop(): Promise<void> {
        await this.scheduler.stop();
    }

    public requestSync(): void {
        this.scheduler.requestSync();
    }

    public async waitUntilFinished(): Promise<void> {
        await this.scheduler.waitUntilFinished();
        const rejection = this.database.state.pending?.rejection;
        if (rejection !== undefined) {
            throw new PermanentSyncError(rejection);
        }
    }

    public async syncLocallyCreatedFile(path: RelativePath): Promise<void> {
        await this.localEvents.record({
            type: LocalEventType.Create,
            path,
            changeId: uuid()
        });
    }

    public async syncLocallyDeletedFile(path: RelativePath): Promise<void> {
        await this.localEvents.record({
            type: LocalEventType.Delete,
            path,
            changeId: uuid()
        });
    }

    public async syncLocallyUpdatedFile({
        oldPath,
        relativePath
    }: {
        oldPath?: RelativePath;
        relativePath: RelativePath;
    }): Promise<void> {
        if (
            oldPath !== undefined &&
            oldPath !== "" &&
            !isInternalPath(oldPath) &&
            !isInternalPath(relativePath)
        ) {
            await this.localEvents.record({
                type: LocalEventType.Move,
                oldPath,
                relativePath,
                changeId: uuid()
            });
        } else {
            // Keystrokes wake reconciliation without invalidating identity plans.
            this.localEvents.pendingPaths.add(relativePath);
            this.requestSync();
        }
    }

    public async flushLocalEvents(): Promise<void> {
        await this.localEvents.flush();
    }

    /** @deprecated Use flushLocalEvents. */
    public async flushLocalChanges(): Promise<void> {
        await this.flushLocalEvents();
    }

    // Reload an uncertain metadata save before starting another attempt.
    public async reloadLocalState(): Promise<void> {
        await this.flushLocalEvents();
        await this.database.reloadFromSave();
    }

    public async retryRejectedRequests(): Promise<void> {
        await this.uploads.retryRejectedRequests();
    }

    private async synchronize(): Promise<void> {
        try {
            await this.synchronizeUntilIdle();
        } catch (error) {
            await this.handleSyncFailure(error);
        }
    }

    private async synchronizeUntilIdle(): Promise<void> {
        await this.reloadLocalState();
        const rejection = this.database.state.pending?.rejection;
        if (rejection !== undefined) {
            throw new PermanentSyncError(rejection);
        }

        if (!this.isFirstSyncComplete) {
            await this.service.resetHistory();
        }

        await this.serverConfig.getConfig();
        if (!this.isFirstSyncComplete) {
            await this.initializeFromServerSnapshot();
        }

        if (!this.scheduler.isStopped) {
            this.onReadyForEvents.trigger();
        }

        do {
            this.scheduler.beginPass();
            // An unknown accepted request must be resolved before observing a
            // newer base, otherwise we can merge our own edit a second time.
            if (this.database.state.pending) {
                await this.uploads.completePendingUpload();
            }

            const remote = await this.remoteHistory.read();
            await this.applyRemoteChanges(remote.manifest, remote);
            if (await this.prepareNextUpload()) {
                await this.uploads.completePendingUpload();
                this.requestSync();
            }
        } while (this.scheduler.needsAnotherPass && !this.scheduler.isStopped);

        if (!this.scheduler.needsAnotherPass && !this.database.state.pending) {
            this.localEvents.pendingPaths.clear();
        }
    }

    private async handleSyncFailure(error: unknown): Promise<void> {
        if (
            error instanceof ServerHistoryChangedError &&
            !this.scheduler.isStopped
        ) {
            try {
                await this.recoverServerHistory();
                this.requestSync();
                return;
            } catch (recoveryError) {
                this.handleAttemptFailure(recoveryError);
                return;
            }
        }

        this.handleAttemptFailure(error);
    }

    private handleAttemptFailure(error: unknown): void {
        if (error instanceof LocalChangesDuringReconciliation) {
            this.requestSync();
            return;
        }

        if (error instanceof SyncResetError && this.scheduler.isStopped) {
            return;
        }

        this.serverConfig.reset();
        this.logger.error(`Sync paused for retry: ${String(error)}`);
        throw error;
    }

    private async recoverServerHistory(): Promise<void> {
        this.onServerHistoryChanged.trigger();
        this.contentCache.reset();
        this.hasScanned = false;
        await this.refreshLocalFiles();
        const planningLocalEventRevision = this.localEvents.revision;
        const previous = this.database.state;
        const next = createEmptyDatabase(previous.vaultKey);
        next.lastAppliedLocalChangeId = previous.lastAppliedLocalChangeId;
        for (const [id, path] of Object.entries(previous.actualFileManifest)) {
            const info = await this.files.fs.stat(path);
            if (info?.kind !== FileKind.File) {
                continue;
            }

            const doc = previous.documents[id];
            const wasPublished =
                previous.parentFileManifest.entries[id] !== undefined;
            if (
                this.settings.isIgnored(path) ||
                this.settings.isOversized(info.size)
            ) {
                const localId = doc?.base && !wasPublished ? uuid() : id;
                next.actualFileManifest[localId] = path;
                next.documents[localId] = {
                    observedHash: doc?.observedHash ?? "",
                    base:
                        doc?.base && wasPublished
                            ? { vaultUpdateId: null, hash: doc.base.hash }
                            : undefined
                };
                (next.excluded ??= {})[localId] =
                    previous.parentFileManifest.entries[id] ?? null;
                continue;
            }

            const snapshot = await this.files.readSnapshot(path);
            if (!snapshot) {
                throw new LocalChangesDuringReconciliation();
            }

            // Accepted content alone does not make a new file synchronized:
            // its unpublished membership remains local work after a restore.
            const clean = wasPublished && doc?.base?.hash === snapshot.hash;
            const localId = doc?.base && !clean ? uuid() : id;
            next.actualFileManifest[localId] = path;
            next.documents[localId] = {
                observedHash: snapshot.hash,
                base: clean
                    ? { vaultUpdateId: null, hash: snapshot.hash }
                    : undefined
            };
        }

        this.localEvents.assertRevision(planningLocalEventRevision);
        // An absent cursor durably abandons all old requests and version IDs.
        // The next initialization clears the transport checkpoint before any request.
        await this.database.commit(next);
    }

    private async initializeFromServerSnapshot(): Promise<void> {
        const vaultSnapshot = await this.service.getVaultSnapshot();
        await this.applyRemoteChanges(vaultSnapshot.fileManifest, {
            cursor: vaultSnapshot.headEventId,
            initial: vaultSnapshot
        });
    }

    private async refreshLocalFiles(initial?: VaultSnapshot): Promise<void> {
        await this.flushLocalEvents();
        const hadChanges = this.localEvents.entries.length > 0;
        this.ignoredFiles = await this.scanner.scan(initial);
        this.hasScanned = true;
        if (hadChanges) {
            await this.localEvents.saveRemainingEvents();
        }
    }

    private async applyRemoteChanges(
        remote: FileManifest,
        {
            cursor,
            initial,
            clearPending = false,
            heads
        }: RemoteApplicationOptions = {}
    ): Promise<void> {
        validateFileManifest(remote.entries);
        await this.refreshLocalFiles(initial);
        const before = { ...this.database.state.actualFileManifest };
        const planningLocalEventRevision = this.localEvents.revision;
        const next = this.database.cloneState();
        if (cursor !== undefined) {
            next.lastSeenUpdateId = cursor;
        }

        if (clearPending) {
            delete next.pending;
        }

        if (remote.fileManifestId < next.parentFileManifest.fileManifestId) {
            await this.database.commit(next);
            return;
        }

        reconcileFileManifest(
            next,
            remote,
            (path) => this.settings.isIgnored(path),
            this.ignoredFiles
        );
        for (const [id, head] of Object.entries(heads ?? {})) {
            (next.documents[id] ??= {}).remote = head;
        }

        if (initial) {
            for (const head of initial.documents) {
                (next.documents[head.documentId] ??= {}).remote =
                    selectContentHead(head);
            }
        }

        const plannedWrites: Record<DocumentId, PlannedContentWrite> = {};
        for (const [id, path] of Object.entries(next.actualFileManifest)) {
            const write = await this.content.planDownload(next, id, path);
            if (write) {
                plannedWrites[id] = write;
            }
        }

        await this.files.executeFilePlan(
            next,
            plannedWrites,
            this.localEvents,
            planningLocalEventRevision
        );
        this.history.recordManifestApplication(
            before,
            this.database.state.actualFileManifest,
            plannedWrites,
            "Remote change applied"
        );
    }

    private async prepareUploadPaths(): Promise<number> {
        let planningLocalEventRevision = this.localEvents.revision;
        const canonical = resolvePaths(
            this.database.state.actualFileManifest,
            this.database.state.parentFileManifest.entries,
            Object.keys(this.database.state.excluded ?? {}),
            [...this.ignoredFiles]
        );
        if (
            !haveSameEntries(canonical, this.database.state.actualFileManifest)
        ) {
            await this.files.executeFilePlan(
                {
                    ...this.database.cloneState(),
                    actualFileManifest: canonical
                },
                {},
                this.localEvents,
                planningLocalEventRevision
            );
            await this.refreshLocalFiles();
            planningLocalEventRevision = this.localEvents.revision;
        }

        // Resolve the map after restoring excluded server paths, then make
        // those allocations visible locally before submitting a manifest.
        const submitted = buildUploadManifest(
            this.database.state,
            this.ignoredFiles
        );
        const local = { ...this.database.state.actualFileManifest };
        for (const [id, path] of Object.entries(submitted)) {
            if (this.database.state.excluded?.[id] === undefined) {
                local[id] = path;
            }
        }

        if (!haveSameEntries(local, this.database.state.actualFileManifest)) {
            await this.files.executeFilePlan(
                { ...this.database.cloneState(), actualFileManifest: local },
                {},
                this.localEvents,
                planningLocalEventRevision
            );
            await this.refreshLocalFiles();
            planningLocalEventRevision = this.localEvents.revision;
        }

        return planningLocalEventRevision;
    }

    private async prepareNextUpload(): Promise<boolean> {
        if (
            this.scheduler.isStopped ||
            this.database.state.pending !== undefined
        ) {
            return false;
        }

        const planningLocalEventRevision = await this.prepareUploadPaths();
        return this.uploads.persistNextUpload(
            this.ignoredFiles,
            planningLocalEventRevision
        );
    }
}
