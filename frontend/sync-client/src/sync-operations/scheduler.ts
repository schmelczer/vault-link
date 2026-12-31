import { type RelativePath, type PathInput, isRelativePath } from "../domain";
import { reconcile, type PassResult, type SyncContext } from "./reconcile";
import { isReservedPath } from "../utils/portable-path";
import { systemClock, type SyncClock } from "../services/clock";
import { EventListeners } from "../utils/data-structures/event-listeners";
import {
    asSyncError,
    SyncError,
    type SyncFailure,
    SyncResetError
} from "../errors/errors";

export enum SyncAttemptStatus {
    IDLE = "idle",
    SYNCING = "syncing",
    FAILED = "failed"
}

interface SchedulerHooks {
    startAttempt: (signal: AbortSignal) => Promise<SyncContext>;
    onFailure: (error: SyncError) => void;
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
    private cancelPoll: (() => void) | undefined;
    private attemptError: SyncError | undefined;

    // An empty set queues a pass even when no specific path changed.
    private pendingPaths: Set<RelativePath> | undefined;
    private fullScanDue = false;
    private refreshQueued = false;
    private completedPass = false;
    private scanningPaths: ReadonlySet<RelativePath> | undefined;

    public constructor(
        private readonly hooks: SchedulerHooks,
        private readonly clock: SyncClock = systemClock
    ) {}

    public get lastFailure(): SyncFailure | undefined {
        return this.attemptError?.failure;
    }

    public get syncAttemptStatus(): SyncAttemptStatus {
        if (this.activeAttempt !== undefined) {
            return SyncAttemptStatus.SYNCING;
        }

        return this.attemptError === undefined
            ? SyncAttemptStatus.IDLE
            : SyncAttemptStatus.FAILED;
    }

    public resume(session: AbortController): void {
        this.session = session;
        this.completedPass = false;
        this.requestSync();
    }

    public async pause(): Promise<void> {
        const { session } = this;
        this.session = undefined;

        session?.abort(new SyncResetError());
        this.clearRetry();
        this.clearPoll();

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
        this.attemptError = undefined;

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
                this.scheduleNext();
            });

        this.onSyncAttemptStatusChanged.trigger(SyncAttemptStatus.SYNCING);
    }

    public localFilesChanged(paths: Iterable<PathInput>): void {
        let changed = false;

        for (const path of paths) {
            if (isReservedPath(path)) {
                continue;
            }

            // A watcher can report the root or an unsupported native name.
            // Let the filesystem listing decide which entries are eligible.
            if (isRelativePath(path)) {
                (this.pendingPaths ??= new Set()).add(path);
            } else {
                this.fullScanDue = true;
            }

            changed = true;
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

        if (this.attemptError !== undefined) {
            throw this.attemptError;
        }
    }

    public reschedule(): void {
        this.clearRetry();
        this.clearPoll();
        this.scheduleNext();
    }

    private scheduleNext(): void {
        if (!this.session || this.activeAttempt !== undefined) {
            return;
        }

        const retry = this.lastFailure?.retry;
        if (retry === "manual" || retry === "automatic") {
            this.clearPoll();

            const delay = this.hooks.interval(true);
            if (retry === "automatic" && delay !== undefined && delay !== 0) {
                this.cancelRetry = this.clock.after(delay, () => {
                    this.requestSync();
                });
            }

            return;
        }

        // A notification may arrive as the last pass finishes.
        if (this.pendingPaths !== undefined) {
            this.requestSync();
            return;
        }

        this.schedulePoll();
    }

    // Targeted edits must never postpone the next full namespace listing.
    private schedulePoll(): void {
        const interval = this.hooks.interval(false);
        if (
            this.cancelPoll ||
            this.fullScanDue ||
            interval === undefined ||
            interval === 0
        ) {
            return;
        }

        this.cancelPoll = this.clock.after(interval, () => {
            this.cancelPoll = undefined;
            this.fullScanDue = true;
            this.requestSync();
        });
    }

    private clearPoll(): void {
        this.cancelPoll?.();
        this.cancelPoll = undefined;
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

            // Only a completed pass can be the baseline for targeted edits.
            if (!this.completedPass || this.fullScanDue) {
                delete context.previousScan;
            }

            this.fullScanDue = false;
            this.completedPass = false;

            try {
                const result = await reconcile(context, paths);
                this.completedPass = result === "complete" && !signal.aborted;
                retriedPaths.clear();

                // A continuous stream of edits can keep one attempt active.
                if (this.completedPass) {
                    this.schedulePoll();
                }

                // One fresh snapshot can resolve a lost acknowledgement.
                // Repeating the same conflict without progress needs backoff.
                if (
                    typeof result === "object" &&
                    typeof previous === "object" &&
                    result.stateTag === previous.stateTag &&
                    result.conflict === previous.conflict
                ) {
                    throw new SyncError(
                        `Repeated upload conflict for “${result.conflict}”`,
                        {
                            kind: "conflict",
                            action: "reviewConflict",
                            retry: "automatic",
                            path: result.conflict
                        }
                    );
                }

                previous = result;
                if (result !== "complete") {
                    this.pendingPaths ??= new Set();
                }
            } catch (error) {
                if (
                    error instanceof SyncError &&
                    error.failure.retry === "nextSync"
                ) {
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
                if (!SyncError.isLocalChange(error)) {
                    throw error;
                }

                const path = isRelativePath(error.failure.path)
                    ? error.failure.path
                    : undefined;
                if (retriedPaths.has(path)) {
                    throw error;
                }

                retriedPaths.add(path);
                if (path !== undefined) {
                    paths.add(path);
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

        this.attemptError = asSyncError(error);
        this.hooks.onFailure(this.attemptError);
    }
}
