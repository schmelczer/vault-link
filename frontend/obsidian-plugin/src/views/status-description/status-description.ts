import "./status-description.scss";

import { connectionMessage, transferDetails } from "sync-client/presentation";
import {
    SyncAttemptStatus,
    type NetworkConnectionStatus,
    type SyncClient
} from "sync-client";

export class StatusDescription {
    private lastConnectionState: NetworkConnectionStatus | undefined;

    private container: HTMLElement | undefined;

    public constructor(private readonly syncClient: SyncClient) {
        syncClient.onTransferProgress.add(() => {
            this.updateDescription();
        });

        syncClient.history.onHistoryUpdated.add(() => {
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

    public display(container: HTMLElement | undefined): void {
        this.container = container;
        this.updateDescription();
    }

    private updateDescription(): void {
        const { container } = this;

        if (!container) {
            return;
        }

        container.empty();
        container.addClass("status-description");

        const { isSyncEnabled, remoteUri } = this.syncClient.settings;
        const status = this.syncClient.syncAttemptStatus;

        if (
            this.lastConnectionState &&
            !this.lastConnectionState.isSuccessful
        ) {
            container.createSpan({
                text: connectionMessage(this.lastConnectionState),
                cls: "error"
            });

            return;
        }

        if (!isSyncEnabled) {
            if (this.lastConnectionState) {
                container.createSpan({
                    text: connectionMessage(this.lastConnectionState) + ". "
                });
            }

            container.createSpan({ text: "Sync is disabled.", cls: "warning" });
            return;
        }

        const transfer = this.syncClient.transferProgress;
        if (transfer) {
            const action =
                transfer.direction === "upload" ? "Uploading" : "Downloading";
            container.createSpan({
                text: `${action} ${transfer.path} · ${transferDetails(transfer)}`
            });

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

        const { success, error } = this.syncClient.history.stats;

        if (success === 0 && error === 0) {
            return;
        }

        container.createSpan({ text: "File operations have succeeded " });
        container.createSpan({
            text: `${success}`,
            cls: ["number", "good"]
        });

        container.createSpan({
            text: " times and failed "
        });
        container.createSpan({
            text: `${error}`,
            cls: ["number", "bad"]
        });

        container.createSpan({
            text: " times."
        });
    }
}
