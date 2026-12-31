import type { DocumentId, RelativePath } from "./domain";
import { systemClock, type SyncClock } from "./services/clock";
import type { ClientStore } from "./persistence/store";
import {
    settingsEffects,
    validateServerUrl,
    type SyncSettings
} from "./persistence/settings";
import type { FileSystemOperations } from "./file-operations/filesystem-operations";
import type { Logger } from "./tracing/logger";
import { SyncHistory } from "./tracing/sync-history";
import { SyncService, type HttpTransport } from "./services/sync-service";
import {
    WebSocketManager,
    type WebSocketConstructor
} from "./services/websocket-manager";
import { TransferTracker } from "./sync-operations/transfer-progress";
import type { SyncContext } from "./sync-operations/reconcile";
import type { ScanExclusions } from "./sync-operations/manifest";
import { CursorTracker } from "./sync-operations/cursor-tracker";
import { SyncScheduler, SyncAttemptStatus } from "./sync-operations/scheduler";
import { EventListeners } from "./utils/data-structures/event-listeners";
import { Lock } from "./utils/data-structures/locks";
import { createClientId } from "./utils/create-client-id";

export interface SessionOptions {
    fs: FileSystemOperations;
    transport?: HttpTransport;
    webSocket?: WebSocketConstructor;
    clock?: SyncClock;
    historyLimit?: number;
}

enum ClientPhase {
    CREATED = "created",
    STARTED = "started",
    DESTROYED = "destroyed"
}

// Own one client's transports and scheduler. Settings changes, reset and
// shutdown serialize through the same lock, even while a sync is in flight.
export class SyncSession {
    public readonly service: SyncService;
    public readonly webSocketManager: WebSocketManager;
    public readonly scheduler: SyncScheduler;
    public readonly cursorTracker: CursorTracker;

    public readonly history: SyncHistory;
    public readonly transfers = new TransferTracker();
    public readonly onSettingsChanged = new EventListeners<
        [SyncSettings, SyncSettings]
    >();

    private readonly fs: FileSystemOperations;

    private readonly lifecycle = new Lock();
    private destroying: Promise<void> | undefined;
    private phase = ClientPhase.CREATED;

    private verifyFiles = true;
    private readonly clock: SyncClock;
    private exclusions: ScanExclusions | undefined;

    public constructor(
        private readonly store: ClientStore,
        private readonly logger: Logger,
        { fs, transport, webSocket, clock, historyLimit }: SessionOptions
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

        this.cursorTracker = new CursorTracker(
            store,
            this.webSocketManager,
            (path) => this.scheduler.isPathDirty(path),
            this.isDocumentExcluded.bind(this),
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

    public get running(): boolean {
        return (
            this.phase === ClientPhase.STARTED &&
            this.store.settings.isSyncEnabled
        );
    }

    public get scan(): ScanExclusions | undefined {
        return this.exclusions;
    }

    public async start(): Promise<void> {
        await this.lifecycle.withLock(() => {
            this.assertNotDestroyed();

            if (this.phase !== ClientPhase.CREATED) {
                throw new Error("SyncClient has already been started");
            }

            this.phase = ClientPhase.STARTED;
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
        const update = structuredClone(change);

        const { current, previous, syncRequested } =
            await this.lifecycle.withLock(async () => {
                this.assertNotDestroyed();

                const before = this.store.settings;
                const after = { ...before, ...update };

                // Reject a bad edit before pausing an active connection.
                if ("remoteUri" in update) {
                    validateServerUrl(update.remoteUri);
                }

                const { reconnect, rescan, rescheduleSync, rescheduleSocket } =
                    settingsEffects(before, after);

                if (this.running && rescan) {
                    // Stop transfers planned under the previous file rules.
                    // Preserve the socket and validated config for a rescan.
                    await this.pause({ reconnect });
                }

                const saved = await this.store
                    .saveSettings(after)
                    .finally(() => {
                        // A failed save leaves the old settings in force.
                        if (rescan) {
                            this.resume();
                        }
                    });

                if (rescheduleSync) {
                    this.scheduler.reschedule();
                }

                if (rescheduleSocket) {
                    this.webSocketManager.rescheduleReconnect();
                }

                return {
                    ...saved,
                    syncRequested: this.running && rescan
                };
            });

        await this.onSettingsChanged.triggerAsync(current, previous);

        if (waitForSync && syncRequested) {
            await this.scheduler.waitUntilFinished();
        }
    }

    public requestSync(): void {
        this.verifyFiles = true;
        this.scheduler.requestSync();
    }

    public async destroy(): Promise<void> {
        if (this.destroying) {
            return this.destroying;
        }

        this.phase = ClientPhase.DESTROYED;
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

    public isDocumentUpToDate(path: RelativePath): boolean {
        const { state } = this.store;
        const id = this.store.findDocumentId(path);

        if (
            id === undefined ||
            state.headEventId === undefined ||
            state.pendingStateTag !== undefined ||
            this.isDocumentExcluded(id, path) ||
            this.scheduler.isPathDirty(path)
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

    public assertNotDestroyed(): void {
        if (this.phase === ClientPhase.DESTROYED) {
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

        const verify = this.verifyFiles;
        this.verifyFiles = false;

        return {
            verify,
            ...(this.exclusions && { previousScan: this.exclusions }),
            fs: this.fs,
            store: this.store,
            service: this.service,
            history: this.history,
            transfers: this.transfers,
            signal,
            mergeableFileExtensions,
            onScan: (exclusions): void => {
                this.exclusions = exclusions;
            },
            onHistoryReset: (): void => {
                this.logger.warn(
                    "Server history changed (backup restored). Resetting sync metadata and reconciling against the latest snapshot."
                );
                this.exclusions = undefined;
                this.cursorTracker.resetHistory();
            }
        };
    }

    private isDocumentExcluded(id: DocumentId, path: RelativePath): boolean {
        // Wait for the scan to check blocked paths and file sizes.
        return (
            this.exclusions === undefined ||
            this.exclusions.documents.has(id) ||
            this.exclusions.excludesPath(path)
        );
    }

    private resume(): void {
        this.exclusions = undefined;

        // A settings rescan can keep the socket open. Withdraw selections
        // from the old policy even if fetching the new snapshot stalls.
        if (this.webSocketManager.isWebSocketConnected) {
            this.cursorTracker.refresh();
        }

        if (this.running) {
            const session = new AbortController();
            this.service.session = session.signal;
            this.verifyFiles = true;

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
    }

    private async pause({ reconnect = true } = {}): Promise<void> {
        const stopped = this.scheduler.pause();

        if (reconnect) {
            this.service.resetConfig();
            this.webSocketManager.stop();
        }

        await stopped;
    }
}
