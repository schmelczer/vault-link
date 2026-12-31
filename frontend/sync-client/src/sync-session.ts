import {
    parseRelativePath,
    type DocumentId,
    type PathInput,
    type RelativePath
} from "./domain";
import { systemClock, type SyncClock } from "./services/clock";
import type { ClientStore } from "./persistence/store";
import {
    settingsEffects,
    supportedSettings,
    validateSettings,
    type SyncSettings
} from "./persistence/settings";
import type { FileSystemOperations } from "./file-operations/filesystem-operations";
import type { Logger } from "./tracing/logger";
import { SyncHistory } from "./tracing/sync-history";
import { SyncService } from "./services/sync-service";
import { WebSocketManager } from "./services/websocket-manager";
import type { SyncClientOptions } from "./sync-client";
import { TransferTracker } from "./sync-operations/transfer-progress";
import type { SyncContext } from "./sync-operations/reconcile";
import type { Scan } from "./sync-operations/manifest";
import { CursorTracker } from "./sync-operations/cursor-tracker";
import { SyncScheduler, SyncAttemptStatus } from "./sync-operations/scheduler";
import { EventListeners } from "./utils/data-structures/event-listeners";
import { Lock } from "./utils/data-structures/locks";
import { createClientId } from "./utils/create-client-id";

export enum DocumentSyncStatus {
    UP_TO_DATE = "UP_TO_DATE",
    SYNCING = "SYNCING",
    AWAITING_CONFIRMATION = "AWAITING_CONFIRMATION",
    BLOCKED = "BLOCKED",
    SYNCING_IS_DISABLED = "SYNCING_IS_DISABLED"
}

// Own one client's transports and scheduler. Settings changes, reset and
// shutdown serialize through the same lock, even while a sync is in flight.
export class SyncSession {
    public readonly fs: FileSystemOperations;
    public readonly service: SyncService;
    public readonly webSocketManager: WebSocketManager;
    public readonly scheduler: SyncScheduler;
    public readonly cursorTracker: CursorTracker;

    public readonly history: SyncHistory;
    public readonly transfers = new TransferTracker();
    public readonly onSettingsChanged = new EventListeners<
        [SyncSettings, SyncSettings]
    >();

    private readonly lifecycle = new Lock();
    private destroying: Promise<void> | undefined;
    private phase: "created" | "started" | "destroyed" = "created";

    private verification: symbol | undefined = Symbol();
    private readonly clock: SyncClock;
    private lastScan: Scan | undefined;

    public constructor(
        public readonly store: ClientStore,
        private readonly logger: Logger,
        { fs, transport, webSocket, clock, historyLimit }: SyncClientOptions
    ) {
        this.fs = fs;
        this.history = new SyncHistory(logger, historyLimit);
        this.clock = clock ?? systemClock;

        const deviceId = createClientId();
        const getSettings = (): SyncSettings => store.settings;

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

                    const { kind, action, retry } = error.failure;
                    logger.error(
                        `Sync failed (${kind}, ${action}, ${retry}): ${String(error)}`
                    );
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

        // Cursors need a verified local path before they can be shared.
        this.cursorTracker = new CursorTracker(
            store,
            this.webSocketManager,
            (path) => this.scheduler.isPathDirty(path),
            (id, path) => !this.lastScan || this.isDocumentBlocked(id, path),
            clock
        );

        this.webSocketManager.onWebSocketStatusChanged.add((connected) => {
            if (connected) {
                // A restored history can have an equal or lower head.
                this.scheduler.requestSync();
            } else {
                // A restarted server may have changed its API or merge policy.
                this.service.resetConfig();
            }
        });

        this.webSocketManager.onRemoteVaultUpdateReceived.add((headEventId) => {
            const current = store.state.headEventId;

            if (current === undefined || headEventId > current) {
                this.scheduler.requestSync();
            }
        });
    }

    public get scan(): Scan | undefined {
        return this.lastScan;
    }

    private get running(): boolean {
        return this.phase === "started" && this.store.settings.isSyncEnabled;
    }

    public async start(): Promise<void> {
        await this.lifecycle.withLock(() => {
            this.assertNotDestroyed();

            if (this.phase !== "created") {
                throw new Error("SyncClient has already been started");
            }

            this.phase = "started";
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
        const update = supportedSettings(change);

        const saved = await this.lifecycle.withLock(async () => {
            this.assertNotDestroyed();

            const before = this.store.settings;
            const after = { ...before, ...update };

            // Reject a bad edit before pausing an active connection.
            validateSettings(update.isSyncEnabled === true ? after : update);

            const { reconnect, rescheduleSync, rescheduleSocket } =
                settingsEffects(before, after);

            if (this.running && reconnect) {
                await this.pause();
            }

            const settings = await this.store
                .saveSettings(after)
                .finally(() => {
                    // A failed save leaves the old settings in force.
                    if (reconnect) {
                        this.resume();
                    }
                });

            if (rescheduleSync) {
                this.scheduler.reschedule();
            }

            if (rescheduleSocket) {
                this.webSocketManager.rescheduleReconnect();
            }

            return { ...settings, syncRequested: this.running && reconnect };
        });

        await this.onSettingsChanged.triggerAsync(
            saved.current,
            saved.previous
        );

        if (waitForSync && saved.syncRequested) {
            await this.scheduler.waitUntilFinished();
        }
    }

    public requestSync(): void {
        this.verification = Symbol();
        this.scheduler.requestSync();
    }

    public async destroy(): Promise<void> {
        if (this.destroying) {
            return this.destroying;
        }

        this.phase = "destroyed";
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

    public documentStatus(input: PathInput): DocumentSyncStatus {
        this.assertNotDestroyed();

        const { state, settings } = this.store;
        if (!settings.isSyncEnabled) {
            return DocumentSyncStatus.SYNCING_IS_DISABLED;
        }

        const path = parseRelativePath(input);
        const id = this.store.findDocumentId(path);

        if (this.isDocumentBlocked(id, path)) {
            return DocumentSyncStatus.BLOCKED;
        }

        if (
            !this.lastScan ||
            id === undefined ||
            state.headEventId === undefined ||
            state.pendingStateTag !== undefined ||
            state.inFlight?.[id] ||
            this.scheduler.isPathDirty(path)
        ) {
            return DocumentSyncStatus.SYNCING;
        }

        const doc = state.docs[id];
        const remote = state.remoteDocs[id];

        if (
            doc?.path !== path ||
            remote?.path !== path ||
            doc.baseVersion !== remote.version ||
            doc.baseContent?.version !== remote.contentVersion ||
            doc.observedHash !== doc.baseContent.hash
        ) {
            return DocumentSyncStatus.SYNCING;
        }

        // A reverted edit can match the snapshot while its upload is in transit.
        return (doc.unconfirmed?.length ?? 0) > 0
            ? DocumentSyncStatus.AWAITING_CONFIRMATION
            : DocumentSyncStatus.UP_TO_DATE;
    }

    public assertNotDestroyed(): void {
        if (this.phase === "destroyed") {
            throw new Error("SyncClient has been destroyed");
        }
    }

    private async startAttempt(signal: AbortSignal): Promise<SyncContext> {
        const { mergeableFileExtensions, cursorHeartbeatMs } =
            await this.service.getConfig();

        signal.throwIfAborted();
        this.cursorTracker.setHeartbeatInterval(cursorHeartbeatMs);

        await this.webSocketManager.start(signal);
        signal.throwIfAborted();

        const { verification } = this;

        return {
            verify: verification !== undefined,
            ...(this.lastScan && { previousScan: this.lastScan }),
            fs: this.fs,
            store: this.store,
            service: this.service,
            history: this.history,
            transfers: this.transfers,
            signal,
            mergeableFileExtensions,
            onScan: (lastScan): void => {
                this.lastScan = lastScan;

                // Consume only the request covered by the committed scan.
                if (this.verification === verification) {
                    this.verification = undefined;
                }
            },
            onHistoryReset: (): void => {
                this.logger.warn(
                    "Server history changed (backup restored). Resetting sync metadata and reconciling against the latest snapshot."
                );
                this.lastScan = undefined;
                this.cursorTracker.resetHistory();
            }
        };
    }

    private isDocumentBlocked(
        id: DocumentId | undefined,
        path: RelativePath
    ): boolean {
        const scan = this.lastScan;
        if (!scan) {
            return this.store.isMetadata(path);
        }

        return (
            scan.isBlocked(path) ||
            (id !== undefined && scan.blockedIds.has(id))
        );
    }

    private resume(): void {
        this.lastScan = undefined;

        if (!this.running) {
            return;
        }

        const session = new AbortController();
        this.service.session = session.signal;
        this.verification = Symbol();

        // Catch missed watcher notifications even on an idle, connected
        // device. Continuous edits must not postpone this verification.
        const cancel = this.clock.every(
            60 * 60_000,
            () => {
                if (
                    this.scheduler.syncAttemptStatus !==
                    SyncAttemptStatus.FAILED
                ) {
                    this.requestSync();
                }
            },
            true
        );
        session.signal.addEventListener("abort", cancel, { once: true });

        this.scheduler.resume(session);
    }

    private async pause(): Promise<void> {
        const stopped = this.scheduler.pause();
        this.service.resetConfig();
        this.webSocketManager.stop();

        await stopped;
    }
}
