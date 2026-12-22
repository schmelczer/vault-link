import "./logs-view.scss";

import type { WorkspaceLeaf } from "obsidian";
import { ItemView, Notice, setIcon } from "obsidian";
import type { LogLine } from "sync-client";
import { LogLevel, meetsLogLevel, type SyncClient } from "sync-client";

export class LogsView extends ItemView {
    public static readonly TYPE = "logs-view";
    public static readonly ICON = "logs";

    private static readonly MAX_OFFSET_FROM_BOTTOM_WITH_AUTO_SCROLL_PX = 300;
    private static readonly MAX_VISIBLE_LINES = 500;

    private unsubscribe: (() => void) | undefined;
    private minLogLevel: LogLevel = LogLevel.INFO;

    public constructor(
        private readonly client: SyncClient,
        leaf: WorkspaceLeaf
    ) {
        super(leaf);
        this.icon = LogsView.ICON;
    }

    private static appendLine(container: HTMLElement, line: LogLine): void {
        const row = container.createDiv({ cls: ["log-message", line.level] });

        row.createSpan({
            text: line.timestamp.toTimeString().slice(0, 8),
            cls: "timestamp"
        });
        row.createSpan({ text: line.message });
    }

    public getViewType(): string {
        return LogsView.TYPE;
    }

    public getDisplayText(): string {
        return "VaultLink logs";
    }

    public override async onOpen(): Promise<void> {
        const container = this.contentEl;
        container.empty();
        container.addClass("logs-view");

        const header = container.createDiv({ cls: "verbosity-selector" });
        header.createEl("h4", { text: "VaultLink logs" });
        const controls = header.createDiv({ cls: "logs-controls" });
        const copy = controls.createEl("button", {
            text: "Copy logs",
            cls: "clickable-icon"
        });
        setIcon(copy, "clipboard-copy");
        copy.setAttribute("aria-label", "Copy all filtered logs");
        copy.addEventListener("click", () => {
            this.copyLogsToClipboard();
        });

        const dropdown = controls.createEl("select");
        const levels = Object.values(LogLevel);

        for (const level of levels) {
            dropdown.createEl("option", {
                text: level.slice(0, 1) + level.slice(1).toLowerCase(),
                value: level
            });
        }

        dropdown.value = this.minLogLevel;

        const lines = container.createDiv({ cls: "logs-container" });
        const render = (): void => {
            const logs = this.client.logger.getMessages(this.minLogLevel);
            lines.empty();

            if (!logs.length) {
                lines.createEl("p", { text: "No logs available yet." });
                return;
            }

            for (const log of logs.slice(-LogsView.MAX_VISIBLE_LINES)) {
                LogsView.appendLine(lines, log);
            }

            lines.scrollTop = lines.scrollHeight;
        };

        dropdown.addEventListener("change", () => {
            const level = levels[dropdown.selectedIndex];

            if (level !== undefined) {
                this.minLogLevel = level;
                render();
            }
        });

        render();

        this.unsubscribe = this.client.logger.onLogEmitted.add((line) => {
            if (!meetsLogLevel(line.level, this.minLogLevel)) {
                return;
            }

            const follow =
                lines.scrollHeight - lines.clientHeight - lines.scrollTop <
                LogsView.MAX_OFFSET_FROM_BOTTOM_WITH_AUTO_SCROLL_PX;

            if (lines.firstElementChild?.tagName === "P") {
                lines.empty();
            }

            LogsView.appendLine(lines, line);

            if (lines.childElementCount > LogsView.MAX_VISIBLE_LINES) {
                lines.firstElementChild?.remove();
            }

            if (follow) {
                lines.scrollTop = lines.scrollHeight;
            }
        });
    }

    public override async onClose(): Promise<void> {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
    }

    private copyLogsToClipboard(): void {
        const logs = this.client.logger.getMessages(this.minLogLevel);

        if (logs.length === 0) {
            new Notice("No logs to copy");
            return;
        }

        const formattedLogs = logs
            .map((logLine) => {
                const timestamp = logLine.timestamp.toLocaleString();
                const level = logLine.level.toUpperCase();

                return `[${timestamp}] ${level}: ${logLine.message}`;
            })
            .join("\n");

        navigator.clipboard
            .writeText(formattedLogs)
            .then(() => {
                new Notice(`Copied ${logs.length} log entries to clipboard`);
            })
            .catch((error: unknown) => {
                this.client.logger.error(
                    `Failed to copy logs to clipboard: ${error}`
                );
                new Notice("Failed to copy logs to clipboard");
            });
    }
}
