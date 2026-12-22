import equal from "fast-deep-equal";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import {
    applyFilePlan,
    type PrepareContentWrite
} from "../file-operations/file-apply";
import {
    createEmptySyncState,
    forkLocalDocument,
    type ClientStore,
    type DocumentId,
    type RelativePath,
    type RemoteDocMeta,
    type VaultUpdateId,
    type SyncState
} from "../persistence/store";
import type { SyncService } from "../services/sync-service";
import type { Logger } from "../tracing/logger";
import type { SyncHistory } from "../tracing/sync-history";
import { prepareDownload } from "./content";
import { recoverFileMoves } from "../file-operations/file-journal";
import { recoverUploads } from "./recovery";
import { scanLocal } from "./local-scan";
import {
    isDocumentUpToDate,
    documentExclusions,
    documentPaths,
    reconcileManifest,
    remoteDocMeta
} from "./manifest";
import { requireStateTag, uploadChanges } from "./upload";
import { isInternalPath, validatePortablePaths } from "../utils/portable-path";
import { systemClock, type SyncClock } from "../services/clock";
import { EventListeners } from "../utils/data-structures/event-listeners";
import {
    AuthenticationError,
    LocalChangesDuringReconciliation,
    PermanentSyncError,
    ServerVersionMismatchError,
    SyncResetError
} from "../errors/errors";

export enum SyncAttemptStatus {
    IDLE = "idle",
    SYNCING = "syncing",
    FAILED = "failed"
}

export enum DocumentSyncStatus {
    UP_TO_DATE = "UP_TO_DATE",
    SYNCING = "SYNCING",
    SYNCING_IS_DISABLED = "SYNCING_IS_DISABLED"
}

interface SyncerHooks {
    onServerConfigReady: () => void;
    onPathsChanged: () => void;
    onHistoryReset: () => void;
}

export class Syncer {
    public readonly onSyncAttemptStatusChanged = new EventListeners<
        [status: SyncAttemptStatus]
    >();

    // Keep the attempt's result available to the settings UI even when
    // the service has already cleared a rejected request for the next retry.
    public configRequest: ReturnType<SyncService["getConfig"]> | undefined;

    private active = false;
    private activeAttempt: Promise<void> | undefined;
    private cancelRetry: (() => void) | undefined;
    private failure: Error | undefined;

    // An empty set queues a pass even when no specific path changed.
    private pendingPaths: Set<RelativePath> | undefined;
    private scanningPaths: ReadonlySet<RelativePath> | undefined;
    private ignoredFiles: ReadonlySet<RelativePath> | undefined;

    public constructor(
        private readonly store: ClientStore,
        private readonly service: SyncService,
        private readonly fs: FileSystemOperations,
        private readonly history: SyncHistory,
        private readonly logger: Logger,
        private readonly hooks: SyncerHooks,
        private readonly clock: SyncClock = systemClock
    ) {}

    public get syncAttemptStatus(): SyncAttemptStatus {
        if (this.activeAttempt !== undefined) {
            return SyncAttemptStatus.SYNCING;
        }

        return this.failure === undefined
            ? SyncAttemptStatus.IDLE
            : SyncAttemptStatus.FAILED;
    }

    public resume(): void {
        this.active = true;
        this.ignoredFiles = undefined;
        this.requestSync();
    }

    public async pause(): Promise<void> {
        this.active = false;
        this.cancelRetry?.();
        this.cancelRetry = undefined;

        await this.activeAttempt;
    }

    public requestSync(): void {
        if (!this.active) {
            return;
        }

        this.pendingPaths ??= new Set();

        if (this.activeAttempt !== undefined) {
            return;
        }

        this.cancelRetry?.();
        this.cancelRetry = undefined;
        this.failure = undefined;

        this.activeAttempt = Promise.resolve()
            .then(async () => {
                if (this.active) {
                    await this.runAttempt();
                }
            })
            .catch((error: unknown) => {
                this.handleAttemptError(error);
            })
            .finally(() => {
                this.finishAttempt();
            });

        this.onSyncAttemptStatusChanged.trigger(SyncAttemptStatus.SYNCING);
    }

    public localFileChanged(path: RelativePath, oldPath?: RelativePath): void {
        if (
            isInternalPath(path) ||
            (oldPath !== undefined && isInternalPath(oldPath))
        ) {
            return;
        }

        this.pendingPaths ??= new Set();

        if (oldPath !== undefined && oldPath !== "") {
            this.pendingPaths.add(oldPath);
        }

        this.pendingPaths.add(path);
        this.requestSync();
        this.hooks.onPathsChanged();
    }

    public remoteVaultChanged(headEventId: VaultUpdateId): void {
        const currentHead = this.store.state.headEventId;
        if (currentHead === undefined || headEventId > currentHead) {
            this.requestSync();
        }
    }

    public isPathDirty(path: RelativePath): boolean {
        return (
            this.pendingPaths?.has(path) === true ||
            this.scanningPaths?.has(path) === true
        );
    }

    public getDocumentSyncingStatus(path: RelativePath): DocumentSyncStatus {
        if (!this.store.settings.isSyncEnabled) {
            return DocumentSyncStatus.SYNCING_IS_DISABLED;
        }

        const upToDate = isDocumentUpToDate(
            this.store.state,
            path,
            this.store.findDocumentId(path),
            (candidate) => this.isPathDirty(candidate),
            this.ignoredFiles,
            (candidate) => this.store.isIgnored(candidate)
        );

        return upToDate
            ? DocumentSyncStatus.UP_TO_DATE
            : DocumentSyncStatus.SYNCING;
    }

    public async waitUntilFinished(): Promise<void> {
        while (this.activeAttempt !== undefined) {
            await this.activeAttempt;
        }

        if (this.failure !== undefined) {
            throw this.failure;
        }
    }

    public reschedule(): void {
        this.cancelRetry?.();
        this.cancelRetry = undefined;

        if (
            !this.active ||
            this.activeAttempt !== undefined ||
            this.failure instanceof PermanentSyncError ||
            this.failure instanceof AuthenticationError ||
            this.failure instanceof ServerVersionMismatchError
        ) {
            return;
        }

        const { syncIntervalMs, networkRetryIntervalMs } = this.store.settings;
        const intervalMs =
            this.failure === undefined
                ? syncIntervalMs
                : networkRetryIntervalMs;

        if (intervalMs !== undefined && intervalMs !== 0) {
            this.cancelRetry = this.clock.after(intervalMs, () => {
                this.requestSync();
            });
        }
    }

    private finishAttempt(): void {
        this.activeAttempt = undefined;
        this.onSyncAttemptStatusChanged.trigger(this.syncAttemptStatus);

        if (
            this.syncAttemptStatus === SyncAttemptStatus.SYNCING ||
            !this.active
        ) {
            return;
        }

        if (this.pendingPaths !== undefined && this.failure === undefined) {
            this.requestSync();
            return;
        }

        this.reschedule();
    }

    private async runAttempt(): Promise<void> {
        this.configRequest = this.service.getConfig();
        await this.configRequest;

        if (this.active) {
            this.hooks.onServerConfigReady();
        }

        while (this.pendingPaths !== undefined && this.active) {
            const paths = this.pendingPaths;
            this.pendingPaths = undefined;

            if (await this.executePass(paths)) {
                this.requestSync();
            }
        }
    }

    private async executePass(paths: Set<RelativePath>): Promise<boolean> {
        this.scanningPaths = paths;

        try {
            return await this.runSyncPass(paths);
        } catch (error) {
            if (
                error instanceof LocalChangesDuringReconciliation &&
                error.path !== undefined
            ) {
                paths.add(error.path);
            }

            for (const path of this.pendingPaths ?? []) {
                paths.add(path);
            }

            this.pendingPaths = paths;
            throw error;
        } finally {
            this.scanningPaths = undefined;
        }
    }

    private async runSyncPass(
        dirtyPaths: ReadonlySet<RelativePath>
    ): Promise<boolean> {
        const { fs, store, service, history, logger } = this;
        const isStopped = (): boolean => !this.active;

        await recoverFileMoves(fs, store);

        const current = store.state;
        const needsRefresh =
            current.pendingStateTag !== undefined ||
            current.inFlight !== undefined;

        const snapshot = await service.getVaultSnapshot(
            needsRefresh ? undefined : current.stateTag,
            current.pendingStateTag ?? current.stateTag
        );

        let baseState: Readonly<SyncState> = current;
        let initial = current.headEventId === undefined;
        let remoteDocs: Record<DocumentId, RemoteDocMeta> = current.remoteDocs;

        if (snapshot !== undefined) {
            remoteDocs = {};

            for (const doc of snapshot.documents) {
                remoteDocs[doc.documentId] = remoteDocMeta(doc);
            }

            validatePortablePaths(
                Object.values(remoteDocs).map((doc) => doc.path)
            );

            const isHistoryReset =
                snapshot.historyReset === true ||
                (current.headEventId !== undefined &&
                    (snapshot.headEventId < current.headEventId ||
                        (snapshot.headEventId === current.headEventId &&
                            snapshot.stateTag !== current.stateTag)));

            if (isHistoryReset) {
                logger.warn(
                    "Server history changed (backup restored). Resetting sync metadata and reconciling against the latest snapshot."
                );
                this.hooks.onHistoryReset();
                this.ignoredFiles = undefined;
                baseState = createEmptySyncState(current.vaultKey);
                initial = true;
            }
        }

        const scan = await scanLocal(
            fs,
            store,
            baseState,
            dirtyPaths,
            initial ? documentPaths(remoteDocs) : undefined
        );

        if (isStopped()) {
            throw new SyncResetError();
        }

        this.ignoredFiles = scan.ignoredFiles;

        if (baseState !== current) {
            for (const [id, doc] of Object.entries(scan.state.docs)) {
                const prior = current.docs[id];
                const digest =
                    prior?.discardedBranchHash ?? prior?.baseContent?.hash;

                if (digest !== undefined && prior?.path === doc.path) {
                    doc.discardedBranchHash = digest;
                }
            }
        }

        const excluded = documentExclusions(
            scan.state,
            remoteDocs,
            store,
            scan.ignoredFiles
        );

        if (snapshot) {
            await recoverUploads(
                scan.state,
                remoteDocs,
                snapshot.stateTag,
                service,
                excluded
            );
        }

        // A remote deletion may race a local edit made from its parent. The
        // deleted identity stays deleted; publish the surviving local work anew.
        for (const [id, doc] of Object.entries(scan.state.docs)) {
            if (
                !remoteDocs[id] &&
                doc.basePath !== undefined &&
                doc.path !== undefined &&
                doc.observedHash !== undefined &&
                (doc.observedHash !== doc.baseContent?.hash ||
                    doc.path !== doc.basePath) &&
                !excluded.has(id)
            ) {
                forkLocalDocument(scan.state, id, doc.path, doc.observedHash);
            }
        }

        const beforeEntries = documentPaths(scan.state.docs);
        const next = reconcileManifest(
            scan.state,
            remoteDocs,
            excluded,
            scan.ignoredFiles
        );

        if (snapshot !== undefined) {
            next.headEventId = snapshot.headEventId;
            next.stateTag = snapshot.stateTag;
            delete next.pendingStateTag;
        }

        const writes = new Map<DocumentId, PrepareContentWrite>();

        for (const [id, doc] of Object.entries(next.docs)) {
            const { path } = doc;
            const remote = next.remoteDocs[id];
            const scanned = scan.state.docs[id];
            const currentPath =
                scanned?.observedHash === undefined ? undefined : scanned.path;

            if (
                path === undefined ||
                remote === undefined ||
                (currentPath !== undefined &&
                    doc.baseContent?.version === remote.contentVersion) ||
                excluded.has(id)
            ) {
                continue;
            }

            writes.set(id, async () =>
                prepareDownload(
                    service,
                    fs,
                    store,
                    id,
                    path,
                    currentPath,
                    doc,
                    remote,
                    requireStateTag(next)
                )
            );
        }

        if (initial || !equal(scan.state, store.state)) {
            await store.commitSync(scan.state);
        }

        const deferred = new Map<DocumentId, string>();

        const written = await applyFilePlan(
            fs,
            store,
            next,
            writes,
            this.hooks.onPathsChanged,
            deferred
        );

        history.recordManifestApplication(
            beforeEntries,
            documentPaths(store.state.docs),
            written,
            "Remote change applied"
        );

        if (isStopped()) {
            return false;
        }

        for (const id of deferred.keys()) {
            excluded.add(id);
        }

        const again = await uploadChanges(
            store,
            service,
            fs,
            history,
            excluded,
            isStopped
        );

        if (deferred.size && !again) {
            throw new Error(
                `Insufficient storage for “${deferred.values().next().value}” (${deferred.size} deferred). Free space to retry.`
            );
        }

        return again;
    }

    private handleAttemptError(error: unknown): void {
        if (error instanceof LocalChangesDuringReconciliation) {
            return;
        }

        if (error instanceof SyncResetError && !this.active) {
            return;
        }

        this.service.resetConfig();
        this.logger.error(`Sync paused for retry: ${String(error)}`);

        this.failure =
            error instanceof Error
                ? error
                : new Error(String(error), { cause: error });
    }
}
