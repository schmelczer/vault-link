import { systemClock, type SyncClock } from "../services/clock";
import type {
    ClientStore,
    RelativePath,
    VaultUpdateId
} from "../persistence/store";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import type { SyncService } from "../services/sync-service";
import type { Logger } from "../tracing/logger";
import type { SyncHistory } from "../tracing/sync-history";
import { EventListeners } from "../utils/data-structures/event-listeners";
import { isInternalPath } from "../utils/portable-path";
import { isDocumentUpToDate } from "./manifest";
import { runSyncPass } from "./sync-pass";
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

        if (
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

    private async runAttempt(): Promise<void> {
        await this.service.getConfig();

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
            return await runSyncPass(
                this.store,
                this.service,
                this.fs,
                this.history,
                this.logger,
                paths,
                () => !this.active,
                (ignoredFiles) => {
                    this.ignoredFiles = ignoredFiles;
                },
                this.hooks.onPathsChanged,
                () => {
                    this.hooks.onHistoryReset();
                    this.ignoredFiles = undefined;
                }
            );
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
