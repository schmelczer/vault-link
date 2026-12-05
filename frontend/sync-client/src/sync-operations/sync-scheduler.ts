import {
    AuthenticationError,
    PermanentSyncError,
    ServerVersionMismatchError
} from "../errors/errors";
import type { Settings } from "../persistence/settings";

export enum SyncPhase {
    Stopped = "stopped",
    Idle = "idle",
    Running = "running",
    RunRequested = "run-requested",
    Stopping = "stopping",
    WaitingToRetry = "waiting-to-retry",
    Blocked = "blocked"
}

/**
 * Serializes sync attempts and owns their timers.
 *
 * start: Stopped -> Idle -> RunRequested
 * requestSync: Idle / WaitingToRetry / Blocked -> RunRequested
 * beginPass: RunRequested -> Running
 * requestSync during a pass: Running -> RunRequested (coalesces notifications)
 * completion: Running -> Idle; failure -> WaitingToRetry or Blocked
 * stop: active attempt -> Stopping -> Stopped; otherwise -> Stopped
 *
 * A pass may finish after stop is requested, but cannot schedule more work.
 */
export class SyncScheduler {
    private phase = SyncPhase.Stopped;
    private activeAttempt?: Promise<void>;
    private timer?: ReturnType<typeof setTimeout>;
    private failure?: Error;

    public constructor(
        private readonly settings: Settings,
        private readonly synchronize: () => Promise<void>,
        private readonly reportRemainingWork: (count: number) => void,
        private readonly hasPendingUpload: () => boolean
    ) {}

    public get currentPhase(): SyncPhase {
        return this.phase;
    }

    public get isStopped(): boolean {
        return (
            this.phase === SyncPhase.Stopped ||
            this.phase === SyncPhase.Stopping
        );
    }

    public get isBusy(): boolean {
        return (
            this.activeAttempt !== undefined ||
            this.needsAnotherPass ||
            this.failure !== undefined
        );
    }

    public get needsAnotherPass(): boolean {
        return this.phase === SyncPhase.RunRequested;
    }

    public start(): void {
        this.failure = undefined;
        this.phase =
            this.activeAttempt === undefined
                ? SyncPhase.Idle
                : SyncPhase.RunRequested;
        this.requestSync();
    }

    public async stop(): Promise<void> {
        clearTimeout(this.timer);
        this.phase =
            this.activeAttempt === undefined
                ? SyncPhase.Stopped
                : SyncPhase.Stopping;
        await this.activeAttempt;
    }

    public requestSync(): void {
        if (this.isStopped) {
            return;
        }

        this.phase = SyncPhase.RunRequested;
        if (this.hasActiveAttempt()) {
            return;
        }

        clearTimeout(this.timer);
        this.failure = undefined;
        // Own the attempt before calling observers or the synchronizer: either
        // can reenter requestSync/stop synchronously.
        const attempt = Promise.withResolvers<undefined>();
        this.activeAttempt = attempt.promise
            .catch((error: unknown) => {
                this.failure =
                    error instanceof Error
                        ? error
                        : new Error(String(error), { cause: error });
            })
            .finally(() => {
                this.finishAttempt();
            });

        try {
            this.reportRemainingWork(1);
            if (
                this.currentPhase === SyncPhase.Stopped ||
                this.currentPhase === SyncPhase.Stopping
            ) {
                attempt.resolve(undefined);
            } else {
                void this.synchronize().then(() => {
                    attempt.resolve(undefined);
                }, attempt.reject);
            }
        } catch (error) {
            attempt.reject(error);
        }
    }

    // Consume all notifications received before the next pass begins.
    public beginPass(): void {
        if (!this.isStopped) {
            this.phase = SyncPhase.Running;
        }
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
        this.reportRemainingWork(
            this.failure !== undefined || this.hasPendingUpload() ? 1 : 0
        );

        // The completion observer can already have started another attempt.
        if (this.hasActiveAttempt()) {
            return;
        }

        if (this.isStopped) {
            this.phase = SyncPhase.Stopped;
            return;
        }

        if (this.needsAnotherPass && this.failure === undefined) {
            this.requestSync();
            return;
        }

        if (
            this.failure instanceof PermanentSyncError ||
            this.failure instanceof AuthenticationError ||
            this.failure instanceof ServerVersionMismatchError
        ) {
            this.phase = SyncPhase.Blocked;
            return;
        }

        this.phase =
            this.failure === undefined
                ? SyncPhase.Idle
                : SyncPhase.WaitingToRetry;
        const { syncIntervalMs, networkRetryIntervalMs } =
            this.settings.getSettings();
        const intervalMs =
            this.failure === undefined
                ? syncIntervalMs
                : networkRetryIntervalMs;
        if (intervalMs !== undefined && intervalMs !== 0) {
            this.timer = setTimeout(() => {
                this.requestSync();
            }, intervalMs);
        }
    }

    private hasActiveAttempt(): boolean {
        return this.activeAttempt !== undefined;
    }
}
