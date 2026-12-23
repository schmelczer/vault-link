import { reconcile, type SyncContext } from "./reconcile";
import type { RelativePath, VaultUpdateId } from "../persistence/state";
import type { SyncService } from "../services/sync-service";
import { isInternalPath } from "../utils/portable-path";
import { systemClock, type SyncClock } from "../services/clock";
import { EventListeners } from "../utils/data-structures/event-listeners";
import {
    isPermanentFailure,
    LocalChangesDuringReconciliation,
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

interface SchedulerHooks extends Omit<SyncContext, "onScan"> {
    onServerConfigReady: () => void;
    onPathsChanged: () => void;
}

export class SyncScheduler {
    public readonly onSyncAttemptStatusChanged = new EventListeners<
        [status: SyncAttemptStatus]
    >();

    // Keep the attempt's result available to the settings UI even when
    // the service has already cleared a rejected request for the next retry.
    public configRequest: ReturnType<SyncService["getConfig"]> | undefined;

    private signal?: AbortSignal;
    private activeAttempt: Promise<void> | undefined;
    private cancelRetry: (() => void) | undefined;
    private failure: Error | undefined;

    // An empty set queues a pass even when no specific path changed.
    private pendingPaths: Set<RelativePath> | undefined;
    private refreshQueued = false;
    private scanningPaths: ReadonlySet<RelativePath> | undefined;
    private ignoredFiles: ReadonlySet<RelativePath> | undefined;

    public constructor(
        private readonly hooks: SchedulerHooks,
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

    private get active(): boolean {
        return this.signal?.aborted === false;
    }

    public resume(signal: AbortSignal): void {
        this.signal = signal;
        this.ignoredFiles = undefined;
        this.requestSync();
    }

    public async pause(): Promise<void> {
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
                if (this.signal && !this.signal.aborted) {
                    await this.runAttempt(this.signal);
                }
            })
            .catch((error: unknown) => {
                this.handleAttemptError(error);
            })
            .finally(() => {
                this.activeAttempt = undefined;
                this.onSyncAttemptStatusChanged.trigger(this.syncAttemptStatus);
                this.reschedule();
            });

        this.onSyncAttemptStatusChanged.trigger(SyncAttemptStatus.SYNCING);
    }

    public localFilesChanged(paths: Iterable<RelativePath>): void {
        let changed = false;

        for (const path of paths) {
            if (!isInternalPath(path)) {
                (this.pendingPaths ??= new Set()).add(path);
                changed = true;
            }
        }

        if (!changed) {
            return;
        }

        this.requestSync();

        // Watchers can report a whole directory one file at a time.
        if (!this.refreshQueued) {
            this.refreshQueued = true;
            queueMicrotask(() => {
                this.refreshQueued = false;
                this.hooks.onPathsChanged();
            });
        }
    }

    public remoteVaultChanged(headEventId: VaultUpdateId): void {
        const currentHead = this.hooks.store.state.headEventId;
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
        if (!this.hooks.store.settings.isSyncEnabled) {
            return DocumentSyncStatus.SYNCING_IS_DISABLED;
        }

        return this.isDocumentUpToDate(path)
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
            isPermanentFailure(this.failure)
        ) {
            return;
        }

        // A local race or a notification during shutdown of the last pass
        // leaves work queued. Network failures still use the retry interval.
        if (this.pendingPaths !== undefined && this.failure === undefined) {
            this.requestSync();
            return;
        }

        const { syncIntervalMs, networkRetryIntervalMs } =
            this.hooks.store.settings;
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

    private isDocumentUpToDate(path: RelativePath): boolean {
        const { state } = this.hooks.store;
        const id = this.hooks.store.findDocumentId(path);

        if (
            id === undefined ||
            state.headEventId === undefined ||
            state.pendingStateTag !== undefined ||
            this.ignoredFiles === undefined ||
            this.isPathDirty(path) ||
            this.ignoredFiles.has(path) ||
            this.hooks.store.files.isIgnored(path)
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

    private async runAttempt(signal: AbortSignal): Promise<void> {
        this.configRequest = this.hooks.service.getConfig();
        const { mergeableFileExtensions } = await this.configRequest;

        if (this.active) {
            this.hooks.onServerConfigReady();
        }

        while (this.pendingPaths !== undefined && this.active) {
            const paths = this.pendingPaths;
            this.pendingPaths = undefined;
            this.scanningPaths = paths;

            try {
                const result = await reconcile(
                    {
                        ...this.hooks,
                        onScan: (ignored) => {
                            this.ignoredFiles = ignored;
                        },
                        onHistoryReset: () => {
                            this.ignoredFiles = undefined;
                            this.hooks.onHistoryReset();
                        }
                    },
                    paths,
                    mergeableFileExtensions,
                    signal
                );

                if (result === "rescan") {
                    this.pendingPaths ??= new Set();
                }
            } catch (error) {
                if (
                    error instanceof LocalChangesDuringReconciliation &&
                    error.path !== undefined
                ) {
                    paths.add(error.path);
                }

                // Retry the failed scan together with edits received during the pass.
                for (const path of this.pendingPaths ?? []) {
                    paths.add(path);
                }

                this.pendingPaths = paths;
                throw error;
            } finally {
                this.scanningPaths = undefined;
                this.hooks.onPathsChanged();
            }
        }
    }

    private handleAttemptError(error: unknown): void {
        if (error instanceof LocalChangesDuringReconciliation) {
            return;
        }

        if (error instanceof SyncResetError && !this.active) {
            return;
        }

        this.hooks.service.resetConfig();
        this.hooks.logger.error(`Sync paused for retry: ${String(error)}`);

        this.failure =
            error instanceof Error
                ? error
                : new Error(String(error), { cause: error });
    }
}
