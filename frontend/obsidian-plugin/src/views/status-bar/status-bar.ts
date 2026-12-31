import "./status-bar.scss";

import { SyncAttemptStatus, type SyncClient } from "sync-client";
import { transferDetails } from "sync-client/presentation";
import type VaultLinkPlugin from "../../vault-link-plugin";

export class StatusBar {
    private readonly statusBarItem: HTMLElement;

    public constructor(
        private readonly plugin: VaultLinkPlugin,
        private readonly syncClient: SyncClient
    ) {
        this.statusBarItem = plugin.addStatusBarItem();

        const refresh = (): void => {
            this.updateStatus();
        };

        syncClient.history.onHistoryUpdated.add(refresh);
        syncClient.onTransferProgress.add(refresh);
        syncClient.onSyncAttemptStatusChanged.add(refresh);
        syncClient.onSettingsChanged.add(refresh);

        refresh();
    }

    private updateStatus(): void {
        this.statusBarItem.empty();

        const container = this.statusBarItem.createDiv({
            cls: ["sync-status"]
        });

        if (!this.syncClient.settings.isSyncEnabled) {
            const button = container.createEl("button", {
                text: "VaultLink is disabled, click to configure",
                cls: "initialize-button"
            });
            button.onclick = this.plugin.openSettings.bind(this.plugin);

            return;
        }

        const transfer = this.syncClient.transferProgress;
        if (transfer) {
            const arrow = transfer.direction === "upload" ? "↑" : "↓";
            container.createSpan({
                text: `${arrow} ${transferDetails(transfer)}`,
                attr: { title: transfer.path }
            });

            return;
        }

        const status = this.syncClient.syncAttemptStatus;

        if (status !== SyncAttemptStatus.IDLE) {
            container.createSpan({
                text:
                    status === SyncAttemptStatus.SYNCING
                        ? "Syncing ⏳"
                        : "Sync failed"
            });
        }

        const { success, error } = this.syncClient.history.stats;

        if (success > 0) {
            container.createSpan({
                text: `${success} ✅`
            });
        }

        if (error > 0) {
            container.createSpan({
                text: `${error} ❌`
            });
        }

        if (!container.childElementCount) {
            container.createSpan({ text: "VaultLink is idle" });
        }
    }
}
