import "./status-description.scss";

import {
    SyncAttemptStatus,
    type HistoryStats,
    type NetworkConnectionStatus,
    type SyncClient
} from "sync-client";

export class StatusDescription {
    private lastHistoryStats: HistoryStats | undefined;
    private lastConnectionState: NetworkConnectionStatus | undefined;

    private readonly statusChangeListeners = new Set<() => unknown>();

    public constructor(private readonly syncClient: SyncClient) {
        void this.updateConnectionState();

        syncClient.history.onHistoryUpdated.add((status) => {
            this.lastHistoryStats = status;
            this.updateDescription();
        });

        this.syncClient.onSyncAttemptStatusChanged.add(() => {
            this.updateDescription();
        });

        this.syncClient.onWebSocketStatusChanged.add(async () =>
            this.updateConnectionState()
        );

        this.syncClient.onSettingsChanged.add(async () =>
            this.updateConnectionState()
        );
    }

    public async updateConnectionState(): Promise<void> {
        this.lastConnectionState = await this.syncClient.checkConnection();
        this.updateDescription();
    }

    public addStatusChangeListener(listener: () => unknown): void {
        this.statusChangeListeners.add(listener);
    }

    public removeStatusChangeListener(listener: () => unknown): void {
        this.statusChangeListeners.delete(listener);
    }

    public renderStatusDescription(container: HTMLElement): void {
        container.empty();
        container.addClass("status-description");

        if (this.lastConnectionState == undefined) {
            container.createSpan({
                text: "VaultLink is starting up…",
                cls: "warning"
            });

            return;
        }

        if (!this.lastConnectionState.isSuccessful) {
            container.createSpan({
                text: `VaultLink failed to connect to the remote server with error '${this.lastConnectionState.serverMessage}'`,
                cls: "error"
            });

            return;
        }

        if (
            this.syncClient.settings.isSyncEnabled &&
            !this.lastConnectionState.isWebSocketConnected
        ) {
            container.createSpan({
                text: `${this.lastConnectionState.serverMessage} but the WebSocket connection could not be established.`,
                cls: "error"
            });

            return;
        }

        container.createSpan({ text: "VaultLink is connected to the server " });
        container.createEl("a", {
            text: this.syncClient.settings.remoteUri,
            href: this.syncClient.settings.remoteUri
        });

        container.createSpan({
            text: ` and has indexed approximately `
        });
        container.createSpan({
            text: `${this.syncClient.documentCount}`,
            cls: "number"
        });

        container.createSpan({
            text: ` documents. `
        });

        if (!this.syncClient.settings.isSyncEnabled) {
            container.createSpan({ text: "Sync is disabled.", cls: "warning" });
            return;
        }

        const status = this.syncClient.syncAttemptStatus;

        if (status === SyncAttemptStatus.FAILED) {
            container.createSpan({
                text: "The last sync attempt failed. ",
                cls: "error"
            });
        } else {
            container.createSpan({
                text:
                    status === SyncAttemptStatus.SYNCING
                        ? "Sync is running. "
                        : "Sync is idle. "
            });
        }

        if (!this.lastHistoryStats) {
            return;
        }

        container.createSpan({ text: "File operations have succeeded " });
        container.createSpan({
            text: `${this.lastHistoryStats.success}`,
            cls: ["number", "good"]
        });

        container.createSpan({
            text: " times and failed "
        });
        container.createSpan({
            text: `${this.lastHistoryStats.error}`,
            cls: ["number", "bad"]
        });

        container.createSpan({
            text: " times."
        });
    }

    private updateDescription(): void {
        this.statusChangeListeners.forEach((listener) => {
            listener();
        });
    }
}
