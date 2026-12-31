import "./settings-tab.scss";

import {
    Notice,
    PluginSettingTab,
    Setting,
    type TextAreaComponent,
    type TextComponent
} from "obsidian";
import type VaultLinkPlugin from "../../vault-link-plugin";
import {
    DEFAULT_SETTINGS,
    isValidVaultName,
    type SyncClient,
    type SyncSettings
} from "sync-client";
import {
    connectionMessage,
    previewGroups,
    previewNote
} from "sync-client/presentation";
import { HistoryView } from "../history/history-view";
import { LogsView } from "../logs/logs-view";
import { StatusDescription } from "../status-description/status-description";

type ConnectionKey = "remoteUri" | "token" | "vaultName";
type NumericKey =
    | "maxFileSizeMB"
    | "requestTimeoutMs"
    | "networkRetryIntervalMs"
    | "syncIntervalMs";

function formatNumber(value: number | undefined): string {
    return value !== undefined && Number.isFinite(value) ? String(value) : "";
}

export class SyncSettingsTab extends PluginSettingTab {
    private readonly draft: Pick<SyncSettings, ConnectionKey>;
    private readonly status: StatusDescription;
    private clearPreview?: () => void;

    public constructor(
        private readonly plugin: VaultLinkPlugin,
        private readonly client: SyncClient
    ) {
        super(plugin.app, plugin);
        this.status = new StatusDescription(client);

        const { remoteUri, token, vaultName } = client.settings;
        this.draft = { remoteUri, token, vaultName };
    }

    public display(): void {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.addClass("vault-link-settings");

        containerEl.createEl("h2", { text: "VaultLink" }).createSpan({
            text: this.plugin.manifest.version,
            cls: "version"
        });

        this.status.display(containerEl.createDiv({ cls: "description" }));

        const buttons = containerEl.createDiv({ cls: "button-container" });

        for (const [text, type] of [
            ["Show history", HistoryView.TYPE],
            ["Show logs", LogsView.TYPE]
        ] as const) {
            buttons.createEl("button", { text }).onclick =
                async (): Promise<void> => {
                    this.plugin.closeSettings();
                    await this.plugin.activateView(type);
                };
        }

        this.clearPreview?.();
        this.renderConnectionSettings();
        this.renderFirstSyncPreview();
        this.renderSyncSettings();

        containerEl.createEl("h3", { text: "Advanced" });

        this.numberSetting(
            "requestTimeoutMs",
            "Request timeout (ms)",
            "The maximum time to wait for a server request."
        );
        this.numberSetting(
            "networkRetryIntervalMs",
            "Network retry interval (ms)",
            "The time to wait before retrying a failed request."
        );
        this.numberSetting(
            "syncIntervalMs",
            "Sync interval (ms)",
            "How often to reconcile when no changes are detected. Leave blank to rely on change notifications.",
            "Disabled"
        );
    }

    public override hide(): void {
        const active = this.containerEl.ownerDocument.activeElement;

        if (
            active instanceof HTMLElement &&
            this.containerEl.contains(active)
        ) {
            active.blur();
        }

        this.clearPreview?.();
        this.status.display(undefined);
        super.hide();
    }

    private renderConnectionSettings(): void {
        this.containerEl.createEl("h3", { text: "Connection" });
        const refreshLabels: (() => void)[] = [];

        const field = (
            key: ConnectionKey,
            name: string,
            description: string,
            placeholder: string
        ): void => {
            const setting = new Setting(this.containerEl).setDesc(description);
            const refresh = (): void => {
                setting.setName(
                    this.draft[key] === this.client.settings[key]
                        ? name
                        : `${name} (unsaved)`
                );
            };

            refresh();
            refreshLabels.push(refresh);

            const configure = (
                input: TextComponent | TextAreaComponent
            ): void => {
                input
                    .setPlaceholder(placeholder)
                    .setValue(this.draft[key])
                    .onChange((raw) => {
                        this.clearPreview?.();
                        this.draft[key] =
                            key === "vaultName"
                                ? raw.trim().toLowerCase()
                                : raw.trim();
                        refresh();
                    });
            };

            if (key === "token") {
                setting
                    .setClass("sync-settings-access-token")
                    .addTextArea(configure);
            } else {
                setting.addText(configure);
            }
        };

        field(
            "remoteUri",
            "Server address",
            "The HTTP or HTTPS base URL of your VaultLink server, including any path prefix.",
            "https://example.com:3000"
        );
        field(
            "token",
            "Access token",
            "Enter the access token issued by your VaultLink server.",
            "ey..."
        );
        field(
            "vaultName",
            "Vault name",
            "The name of the remote vault to sync with.",
            "My Obsidian Vault"
        );

        new Setting(this.containerEl).addButton((button) => {
            const label = "Apply & test connection";

            button.setButtonText(label).onClick(async () => {
                if (!isValidVaultName(this.draft.vaultName)) {
                    new Notice(
                        "Enter a vault name without path separators or control characters."
                    );
                    return;
                }

                const saved = this.client.settings;
                const changed = (
                    ["remoteUri", "token", "vaultName"] as const
                ).some((key) => this.draft[key] !== saved[key]);

                button.setDisabled(true).setButtonText("Checking…");

                try {
                    if (changed) {
                        await this.client.setSettings(this.draft, {
                            waitForSync: false
                        });

                        for (const refresh of refreshLabels) {
                            refresh();
                        }
                    }

                    const result = await this.status.testConnection(changed);
                    new Notice(connectionMessage(result));
                } catch (error) {
                    new Notice(
                        `Could not apply connection settings. ${String(error)}`
                    );
                } finally {
                    button.setDisabled(false).setButtonText(label);
                }
            });
        });
    }

    private renderFirstSyncPreview(): void {
        const { client, containerEl } = this;
        if (client.isVaultBound || client.settings.isSyncEnabled) {
            return;
        }

        const preview = new Setting(containerEl).setDesc(
            "Compare local files with the saved vault without starting sync."
        );
        const results = containerEl.createDiv();
        let request: AbortController | undefined = undefined;

        preview.addButton((button) => {
            const label = "Preview first sync";

            this.clearPreview = (): void => {
                request?.abort();
                request = undefined;
                results.empty();
                button.setButtonText(label);
            };

            button.setButtonText(label).onClick(async () => {
                if (request) {
                    this.clearPreview?.();
                    return;
                }

                const saved = client.settings;
                if (
                    saved.remoteUri !== this.draft.remoteUri ||
                    saved.token !== this.draft.token ||
                    saved.vaultName !== this.draft.vaultName ||
                    !saved.remoteUri
                ) {
                    new Notice(
                        "Apply and test the connection before previewing."
                    );
                    return;
                }

                results.empty();
                button.setButtonText("Cancel preview");
                const controller = new AbortController();
                request = controller;

                try {
                    const groups = await client.previewFirstSync(
                        {},
                        controller.signal
                    );
                    controller.signal.throwIfAborted();

                    results.createEl("p", { text: previewNote });
                    for (const [name, files] of previewGroups(groups)) {
                        const details = results.createEl("details");
                        details.createEl("summary", {
                            text: `${name} (${files.length})`
                        });
                        const list = details.createEl("ul", {
                            cls: "vault-link-preview"
                        });

                        for (const path of files) {
                            list.createEl("li", { text: path });
                        }
                    }
                } catch (error) {
                    if (!controller.signal.aborted) {
                        new Notice(`Could not preview sync. ${String(error)}`);
                    }
                } finally {
                    if (request === controller) {
                        request = undefined;
                        button.setButtonText(label);
                    }
                }
            });
        });
    }

    private renderSyncSettings(): void {
        const { containerEl, client } = this;
        containerEl.createEl("h3", { text: "Sync" });

        const enable = new Setting(containerEl)
            .setName("Enable sync")
            .setDesc(
                "Sync local files with the remote vault. The first sync compares files on both sides."
            );

        new Setting(containerEl)
            .setName("Ignore patterns")
            .setDesc(
                "Enter one glob pattern per line, relative to the vault. For example, use 'ignore/*' or '*.log'."
            )
            .addTextArea((input) => {
                const current = (): string =>
                    client.settings.ignorePatterns.join("\n");

                input
                    .setValue(current())
                    .setPlaceholder("Enter patterns to ignore, one per line");

                input.inputEl.addEventListener("change", () => {
                    const ignorePatterns = input
                        .getValue()
                        .split("\n")
                        .map((line) => line.trim())
                        .filter(Boolean);
                    input.setValue(ignorePatterns.join("\n"));

                    if (input.getValue() !== current()) {
                        void this.save({ ignorePatterns }, () => {
                            input.setValue(current());
                        });
                    }
                });
            });

        this.numberSetting(
            "maxFileSizeMB",
            "Maximum file size (MiB)",
            "Skip files larger than this size. Leave blank for no limit.",
            "Unlimited"
        );

        const restart = new Setting(containerEl)
            .setName("Restart sync")
            .setDesc(
                "Reconnect to the server and check for changes using the saved sync state."
            )
            .addButton((button) => {
                const label = "Restart sync";
                button
                    .setDisabled(!client.settings.isSyncEnabled)
                    .setButtonText(label)
                    .onClick(async () => {
                        button.setDisabled(true).setButtonText("Restarting…");

                        try {
                            await client.reset();
                            new Notice("Sync restarted");
                        } catch (error) {
                            new Notice(
                                `Could not restart sync. ${String(error)}`
                            );
                        } finally {
                            button
                                .setDisabled(!client.settings.isSyncEnabled)
                                .setButtonText(label);
                        }
                    });
            });

        enable.addToggle((toggle) => {
            toggle
                .setValue(client.settings.isSyncEnabled)
                .onChange(async (isSyncEnabled) => {
                    toggle.setDisabled(true);
                    restart.setDisabled(true);

                    await this.save({ isSyncEnabled }, () => {
                        toggle.setValue(client.settings.isSyncEnabled);
                    });

                    if (!client.isVaultBound) {
                        this.display();
                        return;
                    }

                    toggle.setDisabled(false);
                    restart.setDisabled(!client.settings.isSyncEnabled);
                });
        });
    }

    private numberSetting(
        key: NumericKey,
        name: string,
        description: string,
        placeholder = ""
    ): void {
        new Setting(this.containerEl)
            .setName(name)
            .setDesc(description)
            .addText((input) => {
                const reset = (): void => {
                    input.setValue(formatNumber(this.client.settings[key]));
                };

                input.setPlaceholder(placeholder);
                reset();

                input.inputEl.addEventListener("change", () => {
                    const raw = input.getValue().trim();
                    const value = Number(raw);
                    const valid =
                        key === "maxFileSizeMB"
                            ? Number.isFinite(value) && value >= 0
                            : Number.isSafeInteger(value) &&
                              value >=
                                  (key === "networkRetryIntervalMs" ? 0 : 1);

                    const optional =
                        key === "maxFileSizeMB" || key === "syncIntervalMs";

                    if (raw === "" ? !optional : !valid) {
                        reset();
                        return;
                    }

                    const next = raw === "" ? DEFAULT_SETTINGS[key] : value;
                    input.setValue(formatNumber(next));

                    if (next !== this.client.settings[key]) {
                        void this.save({ [key]: next }, reset);
                    }
                });
            });
    }

    private async save(
        change: Partial<SyncSettings>,
        reset: () => void
    ): Promise<void> {
        try {
            this.clearPreview?.();
            await this.client.setSettings(change, { waitForSync: false });
        } catch (error) {
            reset();
            new Notice(`Could not save sync settings. ${String(error)}`);
        }
    }
}
