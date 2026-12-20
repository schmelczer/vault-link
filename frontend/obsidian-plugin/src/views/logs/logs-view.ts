import "./logs-view.scss";

import type { WorkspaceLeaf } from "obsidian";
import { ItemView, Notice, setIcon } from "obsidian";
import type { LogLine } from "sync-client";
import { LogLevel, type SyncClient } from "sync-client";

export class LogsView extends ItemView {
    public static readonly TYPE = "logs-view";
    public static readonly ICON = "logs";

    private static readonly MAX_OFFSET_FROM_BOTTOM_WITH_AUTO_SCROLL_PX = 300;

    private logsContainer: HTMLElement | undefined;
    private readonly logLineToElement = new Map<LogLine, HTMLElement>();
    private minLogLevel: LogLevel = LogLevel.INFO;

    public constructor(
        private readonly client: SyncClient,
        leaf: WorkspaceLeaf
    ) {
        super(leaf);
        this.icon = LogsView.ICON;

        this.client.logger.onLogEmitted.add(() => {
            this.updateView();
        });
    }

    private static createLogLineElement(
        container: HTMLElement,
        logLine: LogLine
    ): HTMLElement {
        return container.createDiv(
            {
                cls: ["log-message", logLine.level]
            },
            (messageContainer) => {
                messageContainer.createEl("span", {
                    text: LogsView.formatTimestamp(logLine.timestamp),
                    cls: "timestamp"
                });
                messageContainer.createEl("span", {
                    text: logLine.message
                });
            }
        );
    }

    private static formatTimestamp(timestamp: Date): string {
        return timestamp.toTimeString().slice(0, 8);
    }

    public getViewType(): string {
        return LogsView.TYPE;
    }

    public getDisplayText(): string {
        return "VaultLink logs";
    }

    public override async onOpen(): Promise<void> {
        const container = this.contentEl;
        container.addClass("logs-view");

        const logLevels = [
            { label: "Debug", value: LogLevel.DEBUG },
            { label: "Info", value: LogLevel.INFO },
            { label: "Warn", value: LogLevel.WARNING },
            { label: "Error", value: LogLevel.ERROR }
        ];

        container.createDiv(
            {
                cls: "verbosity-selector"
            },
            (verbositySection) => {
                verbositySection.createEl("h4", {
                    text: "VaultLink logs"
                });

                const controls = verbositySection.createDiv({
                    cls: "logs-controls"
                });

                const copyButton = controls.createEl("button", {
                    text: "Copy logs",
                    cls: "clickable-icon"
                });
                setIcon(copyButton, "clipboard-copy");

                copyButton.addEventListener("click", () => {
                    this.copyLogsToClipboard();
                });

                controls.createEl("select", {}, (dropdown) => {
                    for (const { label, value } of logLevels) {
                        dropdown.createEl("option", { text: label, value });
                    }

                    dropdown.value = this.minLogLevel;

                    dropdown.addEventListener("change", () => {
                        const level = logLevels[dropdown.selectedIndex];
                        if (!level) {
                            return;
                        }

                        this.minLogLevel = level.value;

                        this.logsContainer?.empty();
                        this.logLineToElement.clear();
                        this.updateView();
                    });
                });
            }
        );

        this.logsContainer = container.createDiv({ cls: "logs-container" });

        this.updateView();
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

    private updateView(): void {
        const container = this.logsContainer;
        if (container === undefined) {
            return;
        }

        const logs = this.client.logger.getMessages(this.minLogLevel);

        if (this.logLineToElement.size === 0 && logs.length > 0) {
            // Clear the "No logs available yet" message
            container.empty();
        }

        const shouldScroll =
            container.scrollTop == 0 ||
            container.scrollHeight -
                container.clientHeight -
                container.scrollTop <
                LogsView.MAX_OFFSET_FROM_BOTTOM_WITH_AUTO_SCROLL_PX;

        logs.forEach((message) => {
            if (this.logLineToElement.has(message)) {
                return;
            }

            const element = LogsView.createLogLineElement(container, message);

            this.logLineToElement.set(message, element);
        });

        const newLines = new Set(logs);

        for (const [logLine, element] of this.logLineToElement) {
            if (!newLines.has(logLine)) {
                element.remove();
                this.logLineToElement.delete(logLine);
            }
        }

        if (logs.length === 0) {
            container.empty();
            container.createEl("p", {
                text: "No logs available yet."
            });
        } else if (shouldScroll) {
            container.scrollTop = container.scrollHeight;
        }
    }
}
