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
        syncClient.history.onHistoryUpdated.add((status) => {
            this.lastHistoryStats = status;
            this.updateDescription();
        });

        syncClient.onSyncAttemptStatusChanged.add((status) => {
            if (status === SyncAttemptStatus.IDLE) {
                this.lastConnectionState = undefined;
            }

            this.updateDescription();
        });

        syncClient.onWebSocketStatusChanged.add(() => {
            this.updateDescription();
        });

        syncClient.onSettingsChanged.add(() => {
            this.lastConnectionState = undefined;
            this.updateDescription();
        });
    }

    public async testConnection(
        useSession: boolean
    ): Promise<NetworkConnectionStatus> {
        const result = await this.syncClient.checkConnection({ useSession });
        this.lastConnectionState = result;
        this.updateDescription();

        return result;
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

        const { isSyncEnabled, remoteUri } = this.syncClient.settings;
        const status = this.syncClient.syncAttemptStatus;

        if (
            this.lastConnectionState &&
            !this.lastConnectionState.isSuccessful
        ) {
            container.createSpan({
                text: this.lastConnectionState.serverMessage,
                cls: "error"
            });

            return;
        }

        if (!isSyncEnabled) {
            if (this.lastConnectionState) {
                container.createSpan({
                    text: this.lastConnectionState.serverMessage + ". "
                });
            }

            container.createSpan({ text: "Sync is disabled.", cls: "warning" });
            return;
        }

        if (!this.syncClient.isWebSocketConnected) {
            container.createSpan({
                text:
                    status === SyncAttemptStatus.FAILED
                        ? "The last sync attempt failed. Check the connection settings and logs."
                        : status === SyncAttemptStatus.SYNCING
                          ? "VaultLink is connecting…"
                          : "The WebSocket is disconnected. VaultLink will retry.",
                cls: status === SyncAttemptStatus.FAILED ? "error" : "warning"
            });

            return;
        }

        container.createSpan({ text: "VaultLink is connected to the server " });
        container.createEl("a", {
            text: remoteUri,
            href: remoteUri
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
