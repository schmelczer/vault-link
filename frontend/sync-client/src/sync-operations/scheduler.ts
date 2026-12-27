import { reconcile, type PassResult, type SyncContext } from "./reconcile";
import type { RelativePath } from "../persistence/state";
import { isInternalPath } from "../utils/portable-path";
import { systemClock, type SyncClock } from "../services/clock";
import { EventListeners } from "../utils/data-structures/event-listeners";
import {
    isPermanentFailure,
    LocalChangesDuringReconciliation,
    SyncResetError,
    UploadSizeError
} from "../errors/errors";

export enum SyncAttemptStatus {
    IDLE = "idle",
    SYNCING = "syncing",
    FAILED = "failed"
}

interface SchedulerHooks {
    startAttempt: (signal: AbortSignal) => Promise<SyncContext>;
    onFailure: (error: unknown) => void;
    interval: (failed: boolean) => number | undefined;
    onPathsChanged: () => void;
}

export class SyncScheduler {
    public readonly onSyncAttemptStatusChanged = new EventListeners<
        [status: SyncAttemptStatus]
    >();

    private session: AbortController | undefined;
    private activeAttempt: Promise<void> | undefined;
    private cancelRetry: (() => void) | undefined;
    private failure: Error | undefined;

    // An empty set queues a pass even when no specific path changed.
    private pendingPaths: Set<RelativePath> | undefined;
    private refreshQueued = false;
    private scanningPaths: ReadonlySet<RelativePath> | undefined;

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

    public resume(session: AbortController): void {
        this.session = session;
        this.requestSync();
    }

    public async pause(): Promise<void> {
        const { session } = this;
        this.session = undefined;

        session?.abort(new SyncResetError());
        this.clearRetry();

        await this.activeAttempt;
    }

    public requestSync(): void {
        if (!this.session) {
            return;
        }

        this.pendingPaths ??= new Set();

        if (this.activeAttempt !== undefined) {
            return;
        }

        this.clearRetry();
        this.failure = undefined;

        const { signal } = this.session;
        this.activeAttempt = Promise.resolve()
            .then(async () => {
                if (!signal.aborted) {
                    await this.runAttempt(signal);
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

    public isPathDirty(path: RelativePath): boolean {
        return (
            this.pendingPaths?.has(path) === true ||
            this.scanningPaths?.has(path) === true
        );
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
        this.clearRetry();

        if (
            !this.session ||
            this.activeAttempt !== undefined ||
            isPermanentFailure(this.failure)
        ) {
            return;
        }

        // A notification may arrive as the last pass finishes.
        const failed =
            this.failure !== undefined &&
            !(this.failure instanceof UploadSizeError);
        if (this.pendingPaths !== undefined && !failed) {
            this.requestSync();
            return;
        }

        const intervalMs = this.hooks.interval(failed);

        if (intervalMs !== undefined && intervalMs !== 0) {
            this.cancelRetry = this.clock.after(intervalMs, () => {
                this.requestSync();
            });
        }
    }

    private clearRetry(): void {
        this.cancelRetry?.();
        this.cancelRetry = undefined;
    }

    private async runAttempt(signal: AbortSignal): Promise<void> {
        const retriedPaths = new Set<RelativePath | undefined>();
        let previous: PassResult = "complete";

        while (this.pendingPaths !== undefined && !signal.aborted) {
            // A reconnect during a pass can invalidate the cached configuration.
            const context = await this.hooks.startAttempt(signal);
            const paths = this.pendingPaths;
            this.pendingPaths = undefined;
            this.scanningPaths = paths;

            try {
                const result = await reconcile(context, paths);
                retriedPaths.clear();

                // One fresh snapshot can resolve a lost acknowledgement.
                // Repeating the same conflict without progress needs backoff.
                if (
                    typeof result === "object" &&
                    typeof previous === "object" &&
                    result.stateTag === previous.stateTag &&
                    result.conflict === previous.conflict
                ) {
                    throw new Error(
                        `Repeated upload conflict for “${result.conflict}”`
                    );
                }

                previous = result;
                if (result !== "complete") {
                    this.pendingPaths ??= new Set();
                }
            } catch (error) {
                if (error instanceof UploadSizeError) {
                    // The rest of the pass finished. Only replay notifications
                    // received since the scan, not this same batch of paths.
                    throw error;
                }

                // Retry the failed scan together with edits received during the pass.
                for (const path of this.pendingPaths ?? []) {
                    paths.add(path);
                }

                this.pendingPaths = paths;

                // Retry each local race once before using the normal delay.
                // A stale listing can otherwise keep requesting snapshots.
                if (
                    !(error instanceof LocalChangesDuringReconciliation) ||
                    retriedPaths.has(error.path)
                ) {
                    throw error;
                }

                retriedPaths.add(error.path);
                if (error.path !== undefined) {
                    paths.add(error.path);
                }
            } finally {
                this.scanningPaths = undefined;
                this.hooks.onPathsChanged();
            }
        }
    }

    private handleAttemptError(error: unknown): void {
        if (error instanceof SyncResetError && !this.session) {
            return;
        }

        this.hooks.onFailure(error);

        this.failure =
            error instanceof Error
                ? error
                : new Error(String(error), { cause: error });
    }
}
