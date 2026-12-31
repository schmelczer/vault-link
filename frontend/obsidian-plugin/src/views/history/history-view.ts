import "./history-view.scss";

import type { IconName, WorkspaceLeaf } from "obsidian";
import { ItemView, setIcon } from "obsidian";
import { intlFormatDistance } from "date-fns";
import type { HistoryEntry, SyncClient } from "sync-client";
import { SyncType } from "sync-client";
import { historyMessage } from "sync-client/presentation";

interface HistoryCard {
    card: HTMLElement;
    time: HTMLTimeElement;
}

export class HistoryView extends ItemView {
    public static readonly TYPE = "history-view";
    public static readonly ICON = "square-stack";

    private static readonly icons: Record<SyncType, IconName> = {
        [SyncType.CREATE]: "file-plus",
        [SyncType.DELETE]: "trash-2",
        [SyncType.UPDATE]: "file-pen-line",
        [SyncType.MOVE]: "move-right",
        [SyncType.SKIPPED]: "circle-slash"
    };

    private cleanup: (() => void) | undefined;

    public constructor(
        private readonly client: SyncClient,
        leaf: WorkspaceLeaf
    ) {
        super(leaf);
        this.icon = HistoryView.ICON;
    }

    private static renderSyncItemTitle(
        element: HTMLElement,
        entry: HistoryEntry
    ): void {
        setIcon(element.createDiv(), HistoryView.icons[entry.details.type]);

        let fileName = entry.details.relativePath.split("/").pop() ?? "";
        fileName = fileName.replace(/\.md$/, "");

        element.createEl("span", {
            text:
                entry.details.type === SyncType.SKIPPED
                    ? `Skipped: ${fileName}`
                    : fileName
        });
    }

    public getViewType(): string {
        return HistoryView.TYPE;
    }

    public getDisplayText(): string {
        return "VaultLink history";
    }

    public override async onOpen(): Promise<void> {
        this.contentEl.empty();
        this.contentEl.createEl("h4", { text: "VaultLink history" });
        const container = this.contentEl.createDiv({ cls: "logs-container" });
        const cards = new Map<HistoryEntry, HistoryCard>();
        const visible = new Set<Element>();

        function refreshTime(time: Element): void {
            const date = new Date(time.getAttribute("datetime") ?? "");
            time.textContent = intlFormatDistance(date, new Date());
        }

        const observer = new IntersectionObserver((changes) => {
            for (const { target, isIntersecting } of changes) {
                if (isIntersecting && target.isConnected) {
                    visible.add(target);
                    refreshTime(target);
                } else {
                    visible.delete(target);
                }
            }
        });

        const add = (entry: HistoryEntry): HTMLElement => {
            const row = this.createHistoryCard(container, entry);
            cards.set(entry, row);
            observer.observe(row.time);

            return row.card;
        };

        for (const entry of this.client.history.entries) {
            add(entry);
        }

        const empty = cards.size
            ? undefined
            : container.createEl("p", {
                  text: "No update has happened yet."
              });

        const unsubscribe = this.client.history.onHistoryUpdated.add(
            (_, entry, removed) => {
                if (!entry) {
                    return;
                }

                empty?.remove();

                if (removed) {
                    const old = cards.get(removed);

                    if (old) {
                        visible.delete(old.time);
                        observer.unobserve(old.time);
                        old.card.remove();
                        cards.delete(removed);
                    }
                }

                container.prepend(add(entry));
            }
        );

        const timer = setInterval(() => {
            visible.forEach(refreshTime);
        }, 15_000);

        this.cleanup = (): void => {
            unsubscribe();
            clearInterval(timer);
            observer.disconnect();
        };
    }

    public override async onClose(): Promise<void> {
        this.cleanup?.();
        this.cleanup = undefined;
    }

    private createHistoryCard(
        container: HTMLElement,
        entry: HistoryEntry
    ): HistoryCard {
        const { details, author } = entry;
        const message = historyMessage(entry);
        const { relativePath } = details;
        const card = container.createDiv({
            cls: ["history-card", entry.status.toLowerCase()]
        });

        if (this.app.vault.getFileByPath(relativePath)) {
            card.addClass("clickable");
            card.addEventListener("click", () => {
                this.app.workspace
                    .openLinkText(relativePath, relativePath, false)
                    .catch((error: unknown) => {
                        this.client.logger.error(
                            `Failed to open link for ${relativePath}: ${error}`
                        );
                    });
            });
        }

        const header = card.createDiv({ cls: "history-card-header" });
        const title = header.createEl("h5", { cls: "history-card-title" });
        HistoryView.renderSyncItemTitle(title, entry);

        const timestamp = header.createSpan({ cls: "history-card-timestamp" });
        const time = timestamp.createEl("time", {
            text: entry.timestamp.toTimeString().slice(0, 8)
        });
        time.dateTime = entry.timestamp.toISOString();

        if (author !== undefined) {
            timestamp.appendText(` by ${author}`);
        }

        card.createEl("p", {
            cls: "history-card-message",
            text:
                details.type === SyncType.MOVE
                    ? `${message}. Moved from '${details.movedFrom}' to '${relativePath}'`
                    : `${message}.`
        });

        return { card, time };
    }
}
