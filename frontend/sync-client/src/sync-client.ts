import type { NetworkConnectionStatus } from "./types/network-connection-status";
import {
    ClientStore,
    isSyncStateEmpty,
    type MetadataPersistenceProvider,
    type RelativePath
} from "./persistence/store";
import {
    Settings,
    DEFAULT_SETTINGS,
    getVaultKey,
    type SyncSettings
} from "./persistence/settings";
import type { FileSystemOperations } from "./file-operations/filesystem-operations";
import { Logger } from "./tracing/logger";
import { SyncHistory } from "./tracing/sync-history";
import { SyncService } from "./services/sync-service";
import { ServerConfig } from "./services/server-config";
import { WebSocketManager } from "./services/websocket-manager";
import { SyncLoop } from "./sync-operations/sync-loop";
import { CursorTracker } from "./sync-operations/cursor-tracker";
import { EventListeners } from "./utils/data-structures/event-listeners";
import { createClientId } from "./utils/create-client-id";
import { ClientPhase } from "./types/client-phase";
import { DocumentSyncStatus } from "./types/document-sync-status";
import type { CursorSpan } from "./services/types/CursorSpan";
import { isInternalPath } from "./utils/portable-path";
import { FixedSizeDocumentCache } from "./utils/data-structures/fix-sized-cache";
import { Lock } from "./utils/data-structures/locks";

export class SyncClient {
    private readonly lifecycle = new Lock();
    private destroying?: Promise<void>;
    private phase = ClientPhase.Created;

    private constructor(
        public readonly logger: Logger,
        private readonly history: SyncHistory,
        private readonly settingsStore: Settings,
        private readonly store: ClientStore,
        private readonly loop: SyncLoop,
        private readonly webSocketManager: WebSocketManager,
        private readonly service: SyncService,
        private readonly serverConfig: ServerConfig,
        private readonly cursorTracker: CursorTracker,
        private readonly fileChanges: EventListeners<
            (path: RelativePath) => unknown
        >,
        private readonly contentCache: FixedSizeDocumentCache,
        private readonly persistence: MetadataPersistenceProvider
    ) {
        loop.onServerHistoryChanged.add(() => {
            cursorTracker.reset();
        });

        loop.onReadyForEvents.add(() => {
            if (
                this.phase === ClientPhase.Started &&
                settingsStore.getSettings().isSyncEnabled
            ) {
                webSocketManager.start();
            }
        });
    }

    public get documentCount(): number {
        return this.store.documentCount;
    }

    public get isWebSocketConnected(): boolean {
        return this.webSocketManager.isWebSocketConnected;
    }

    public get onSyncHistoryUpdated(): SyncHistory["onHistoryUpdated"] {
        return this.history.onHistoryUpdated;
    }

    public get onSettingsChanged(): Settings["onSettingsChanged"] {
        return this.settingsStore.onSettingsChanged;
    }

    public get onRemainingOperationsCountChanged(): SyncLoop["onRemainingOperationsCountChanged"] {
        return this.loop.onRemainingOperationsCountChanged;
    }

    public get onWebSocketStatusChanged(): WebSocketManager["onWebSocketStatusChanged"] {
        return this.webSocketManager.onWebSocketStatusChanged;
    }

    public get onRemoteCursorsUpdated(): CursorTracker["onRemoteCursorsUpdated"] {
        return this.cursorTracker.onRemoteCursorsUpdated;
    }

    public get historyEntries(): SyncHistory["entries"] {
        return this.history.entries;
    }

    public get settings(): SyncSettings {
        return this.settingsStore.getSettings();
    }

    public static async create({
        fs,
        persistence,
        fetch,
        webSocket
    }: {
        fs: FileSystemOperations;
        persistence: MetadataPersistenceProvider;
        fetch?: typeof globalThis.fetch;
        webSocket?: typeof globalThis.WebSocket;
    }): Promise<SyncClient> {
        const logger = new Logger();
        const store = await ClientStore.load(persistence, getVaultKey);

        const settings = new Settings(
            logger,
            store.initialSettings,
            async (data) => store.saveSettings(data)
        );

        const deviceId = createClientId();
        const service = new SyncService(
            deviceId,
            settings,
            fetch,
            (): string | undefined => store.state.historyCheckpoint
        );

        const serverConfig = new ServerConfig(service);
        const notifier = new EventListeners<(path: RelativePath) => unknown>();
        const websocket = new WebSocketManager(
            deviceId,
            logger,
            settings,
            webSocket
        );
        const history = new SyncHistory(logger);
        const contentCache = new FixedSizeDocumentCache(
            settings.getSettings().diffCacheSizeMB * 1024 * 1024
        );

        const loop = new SyncLoop({
            logger,
            store,
            settings,
            service,
            websocket,
            fs,
            serverConfig,
            history,
            contentCache,
            onPathsChanged: (paths): void => {
                for (const path of paths) {
                    notifier.trigger(path);
                }
            }
        });

        const cursors = new CursorTracker(store, websocket, fs, notifier);

        return new SyncClient(
            logger,
            history,
            settings,
            store,
            loop,
            websocket,
            service,
            serverConfig,
            cursors,
            notifier,
            contentCache,
            persistence
        );
    }

    public async start(): Promise<void> {
        await this.lifecycle.withLock(async () => {
            this.assertNotDestroyed();
            if (this.phase === ClientPhase.Started) {
                throw new Error("SyncClient has already been started");
            }

            await this.loop.reloadLocalState();
            await this.store.bindVault(
                getVaultKey(this.settingsStore.getSettings())
            );

            // destroy() can interrupt the metadata work above before acquiring
            // the lifecycle lock. Its terminal state must not be overwritten.
            if (this.phase === ClientPhase.Destroyed) {
                return;
            }

            this.phase = ClientPhase.Started;
            await this.resume();
        });
    }

    // Restart transports; never discard in-flight receipts.
    public async reset(): Promise<void> {
        await this.lifecycle.withLock(async () => {
            this.assertNotDestroyed();
            await this.pause();
            this.serverConfig.reset();
            this.cursorTracker.reset();
            await this.resume();
        });
    }

    public async setSettings(change: Partial<SyncSettings>): Promise<void> {
        const update = structuredClone(change);

        const notification = await this.lifecycle.withLock(async () => {
            this.assertNotDestroyed();
            const old = this.settingsStore.getSettings();
            const next = { ...old, ...update };
            if (
                getVaultKey(next) !== getVaultKey(old) &&
                (!isSyncStateEmpty(this.store.state) ||
                    this.store.hasPendingEvents)
            ) {
                throw new Error(
                    "Changing vaults requires a separate state store and client; existing sync state must not be reset"
                );
            }

            try {
                if (this.phase === ClientPhase.Started) {
                    await this.pause();
                }

                await this.store.reloadIfUncertain();
                await this.settingsStore.setSettings(update, false);
                this.contentCache.resize(next.diffCacheSizeMB * 1024 * 1024);
                await this.store.bindVault(getVaultKey(next));
            } catch (error) {
                this.serverConfig.reset();
                this.contentCache.resize(
                    this.settingsStore.getSettings().diffCacheSizeMB *
                        1024 *
                        1024
                );
                await this.resume().catch((resumeError: unknown) => {
                    this.logger.error(
                        `Settings recovery could not resume sync: ${String(resumeError)}`
                    );
                });
                throw error;
            }

            this.serverConfig.reset();
            await this.resume();
            return [this.settingsStore.getSettings(), old] as const;
        });
        await this.settingsStore.onSettingsChanged.triggerAsync(
            ...notification
        );
    }

    public async setSetting<K extends keyof SyncSettings>(
        key: K,
        value: SyncSettings[K]
    ): Promise<void> {
        await this.setSettings({ [key]: value });
    }

    public async reloadSettings(): Promise<void> {
        const stored = await this.persistence.load();
        await this.setSettings({ ...DEFAULT_SETTINGS, ...stored?.settings });
    }

    public async checkConnection(): Promise<NetworkConnectionStatus> {
        const result = await this.serverConfig.checkConnection();
        return {
            isSuccessful: result.isSuccessful,
            serverMessage: result.message,
            isWebSocketConnected: this.isWebSocketConnected
        };
    }

    // Notifications enqueue work. Use waitUntilFinished() to await convergence.
    public async syncLocallyCreatedFile(path: RelativePath): Promise<void> {
        this.assertNotDestroyed();
        if (isInternalPath(path)) {
            return;
        }

        this.fileChanges.trigger(path);
        await this.loop.syncLocallyCreatedFile(path);
    }

    public async syncLocallyDeletedFile(path: RelativePath): Promise<void> {
        this.assertNotDestroyed();
        if (isInternalPath(path)) {
            return;
        }

        this.fileChanges.trigger(path);
        await this.loop.syncLocallyDeletedFile(path);
    }

    public async syncLocallyUpdatedFile(change: {
        oldPath?: RelativePath;
        relativePath: RelativePath;
    }): Promise<void> {
        this.assertNotDestroyed();
        if (
            isInternalPath(change.relativePath) ||
            (change.oldPath !== undefined &&
                change.oldPath !== "" &&
                isInternalPath(change.oldPath))
        ) {
            return;
        }

        this.fileChanges.trigger(change.relativePath);
        await this.loop.syncLocallyUpdatedFile(change);
    }

    public async updateLocalCursors(
        cursors: Record<RelativePath, CursorSpan[]>
    ): Promise<void> {
        this.assertNotDestroyed();
        await this.cursorTracker.sendLocalCursorsToServer(cursors);
    }

    public getDocumentSyncingStatus(path: RelativePath): DocumentSyncStatus {
        this.assertNotDestroyed();
        if (!this.settingsStore.getSettings().isSyncEnabled) {
            return DocumentSyncStatus.SYNCING_IS_DISABLED;
        }

        return this.loop.isDocumentUpToDate(path)
            ? DocumentSyncStatus.UP_TO_DATE
            : DocumentSyncStatus.SYNCING;
    }

    public async waitUntilFinished(): Promise<void> {
        this.assertNotDestroyed();
        await this.loop.waitUntilFinished();
    }

    public async destroy(): Promise<void> {
        if (this.destroying) {
            return this.destroying;
        }

        this.phase = ClientPhase.Destroyed;
        this.service.pause();
        const stopped = this.loop.stop();
        this.destroying = this.lifecycle.withLock(async () => {
            try {
                await this.webSocketManager.stop();
                await stopped;
                await this.loop.flushLocalEvents();
            } finally {
                this.cursorTracker.reset();
            }
        });
        return this.destroying;
    }

    private assertNotDestroyed(): void {
        if (this.phase === ClientPhase.Destroyed) {
            throw new Error("SyncClient has been destroyed");
        }
    }

    private async resume(): Promise<void> {
        if (
            this.phase !== ClientPhase.Started ||
            !this.settingsStore.getSettings().isSyncEnabled
        ) {
            return;
        }

        await this.store.bindVault(
            getVaultKey(this.settingsStore.getSettings())
        );
        this.service.resume();
        this.loop.start();
        await this.loop.waitUntilFinished();
    }

    private async pause(): Promise<void> {
        const stopped = this.loop.stop();
        this.service.pause();
        await this.webSocketManager.stop();
        await stopped;
    }
}
