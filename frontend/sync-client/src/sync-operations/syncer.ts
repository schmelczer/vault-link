import { v4 as uuid } from "uuid";
import type { RelativePath } from "../persistence/database";
import type { WebSocketManager } from "../services/websocket-manager";
import type { Logger } from "../tracing/logger";
import { EventListeners } from "../utils/data-structures/event-listeners";
import { isInternalPath } from "../utils/portable-path";
import {
    LocalChangesDuringReconciliation,
    ServerHistoryChangedError,
    SyncResetError
} from "../errors/errors";
import { LocalEventJournal } from "./local-event-journal";
import { LocalEventType } from "./local-events";
import { SyncScheduler } from "./sync-scheduler";
import { SyncEngine, type SyncEngineOptions } from "./sync-engine";

export interface SyncerOptions extends Omit<SyncEngineOptions, "localEvents"> {
    logger: Logger;
    websocket: WebSocketManager;
    localEvents?: LocalEventJournal;
}

// Host wakeups and lifecycle around the serial engine.
export class Syncer {
    public readonly onReadyForEvents = new EventListeners<() => void>();
    public readonly onServerHistoryChanged = new EventListeners<() => void>();
    public readonly onRemainingOperationsCountChanged = new EventListeners<
        (count: number) => unknown
    >();
    public readonly engine: SyncEngine;
    public readonly localEvents: LocalEventJournal;
    private readonly scheduler: SyncScheduler;

    public constructor(private readonly options: SyncerOptions) {
        this.localEvents =
            options.localEvents ??
            new LocalEventJournal(
                async () => options.files.readWorkingIdentityState(),
                () => {
                    this.requestSync();
                },
                { entries: [], save: async (): Promise<void> => undefined }
            );
        this.engine = new SyncEngine({
            ...options,
            localEvents: this.localEvents
        });
        this.scheduler = new SyncScheduler(
            options.settings,
            async () => this.synchronize(),
            (count) => {
                this.onRemainingOperationsCountChanged.trigger(count);
            },
            () => options.database.state.pending !== undefined
        );
        // Failed upgrades and disconnected transports still require HTTP catchup.
        options.websocket.onWebSocketStatusChanged.add(() => {
            this.requestSync();
        });
        options.websocket.onRemoteVaultUpdateReceived.add(async () => {
            this.requestSync();
        });
    }

    public get isFirstSyncComplete(): boolean {
        return this.engine.isInitialized;
    }

    public get hasPendingLocalEvents(): boolean {
        return this.localEvents.entries.length > 0;
    }

    public get isBusy(): boolean {
        return (
            this.scheduler.isBusy ||
            this.options.database.state.pending !== undefined
        );
    }

    public isDocumentUpToDate(path: RelativePath): boolean {
        return this.engine.isDocumentUpToDate(path);
    }

    public start(): void {
        this.engine.invalidateObservation();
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
        this.engine.assertNoRejection();
    }

    public async reloadLocalState(): Promise<void> {
        await this.engine.reloadLocalState();
    }

    public async retryRejectedRequests(): Promise<void> {
        await this.engine.retryRejectedRequests();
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

    private async synchronize(): Promise<void> {
        try {
            await this.engine.initialize();
            if (!this.scheduler.isStopped) {
                this.onReadyForEvents.trigger();
            }

            do {
                this.scheduler.beginPass();
                if (
                    await this.engine.synchronizePass(
                        () => this.scheduler.isStopped
                    )
                ) {
                    this.requestSync();
                }
            } while (
                this.scheduler.needsAnotherPass &&
                !this.scheduler.isStopped
            );

            if (
                !this.scheduler.needsAnotherPass &&
                !this.options.database.state.pending
            ) {
                this.localEvents.pendingPaths.clear();
            }
        } catch (error) {
            await this.handleSyncFailure(error);
        }
    }

    private async handleSyncFailure(error: unknown): Promise<void> {
        if (
            error instanceof ServerHistoryChangedError &&
            !this.scheduler.isStopped
        ) {
            try {
                this.onServerHistoryChanged.trigger();
                await this.engine.recoverServerHistory();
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

        this.options.serverConfig.reset();
        this.options.logger.error(`Sync paused for retry: ${String(error)}`);
        throw error;
    }
}
