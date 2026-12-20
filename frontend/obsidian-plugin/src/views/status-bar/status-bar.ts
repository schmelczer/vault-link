import "./status-bar.scss";

import {
    SyncAttemptStatus,
    type HistoryStats,
    type SyncClient
} from "sync-client";
import type VaultLinkPlugin from "../../vault-link-plugin";

export class StatusBar {
    private readonly statusBarItem: HTMLElement;

    private lastHistoryStats: HistoryStats | undefined;

    public constructor(
        private readonly plugin: VaultLinkPlugin,
        private readonly syncClient: SyncClient
    ) {
        this.statusBarItem = plugin.addStatusBarItem();

        this.syncClient.history.onHistoryUpdated.add((status) => {
            this.lastHistoryStats = status;
            this.updateStatus();
        });

        this.syncClient.onSyncAttemptStatusChanged.add(() => {
            this.updateStatus();
        });

        this.syncClient.onSettingsChanged.add(() => {
            this.updateStatus();
        });

        this.updateStatus();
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

        let hasShownMessage = false;

        const status = this.syncClient.syncAttemptStatus;

        if (status !== SyncAttemptStatus.IDLE) {
            hasShownMessage = true;
            container.createSpan({
                text:
                    status === SyncAttemptStatus.SYNCING
                        ? "Syncing ⏳"
                        : "Sync failed"
            });
        }

        if ((this.lastHistoryStats?.success ?? 0) > 0) {
            hasShownMessage = true;
            container.createSpan({
                text: `${this.lastHistoryStats?.success ?? 0} ✅`
            });
        }

        if ((this.lastHistoryStats?.error ?? 0) > 0) {
            hasShownMessage = true;
            container.createSpan({
                text: `${this.lastHistoryStats?.error ?? 0} ❌`
            });
        }

        if (!hasShownMessage) {
            container.createSpan({ text: "VaultLink is idle" });
        }
    }
}
