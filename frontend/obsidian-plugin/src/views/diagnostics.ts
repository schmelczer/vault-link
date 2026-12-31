import { Modal, Notice, type App } from "obsidian";
import type { FileDiagnostic, SyncClient } from "sync-client";

export class DiagnosticsModal extends Modal {
    private readonly controller = new AbortController();

    public constructor(
        app: App,
        private readonly client: SyncClient
    ) {
        super(app);
    }

    public override onOpen(): void {
        this.titleEl.setText("Sync diagnostics and local recovery");
        const results = this.contentEl.createDiv();
        const recovery = this.contentEl.createDiv();

        void this.check(results).catch((error: unknown) => {
            results.setText(String(error));
        });
        void this.list(recovery).catch((error: unknown) => {
            recovery.setText(String(error));
        });
    }

    public override onClose(): void {
        this.controller.abort();
        this.contentEl.empty();
    }

    private async check(container: HTMLElement): Promise<void> {
        container.setText("Checking files…");
        const report = await this.client.checkIntegrity(this.controller.signal);
        container.empty();

        for (const warning of report.warnings) {
            container.createEl("p", { text: warning, cls: "mod-warning" });
        }

        const filter = container.createEl("input", {
            type: "search",
            placeholder: "Filter by file or status"
        });
        const results = container.createDiv();
        const render = (): void => {
            const query = filter.value.toLowerCase();
            const matches = report.files.filter((row) =>
                [row.path, row.status, row.reason, row.serverPath].some(
                    (text) => text?.toLowerCase().includes(query) === true
                )
            );
            results.empty();
            results.createEl("h3", { text: "Files · " + matches.length });

            let index = 0;
            const more = results.createEl("button", {
                text: "Show more files"
            });

            const show = (): void => {
                for (const row of matches.slice(index, index + 50)) {
                    this.describe(results, row);
                }

                index += 50;
                more.hidden = index >= matches.length;
                results.appendChild(more);
            };

            more.onclick = show;
            show();
        };

        filter.oninput = render;
        render();
    }

    private describe(container: HTMLElement, row: FileDiagnostic): void {
        const details = container.createEl("details");
        details.createEl("summary", { text: row.path + " · " + row.status });
        details.createEl("p", { text: row.reason });

        if (row.serverPath !== undefined && row.path !== row.serverPath) {
            details.createDiv({ text: "Server path · " + row.serverPath });
        }

        details.createDiv({
            text:
                "Checkpoint · " +
                (row.checkpointVersion ?? "—") +
                " · " +
                (row.checkpointHash ?? "—")
        });
        details.createDiv({
            text:
                "Server · " +
                (row.serverVersion ?? "—") +
                " · " +
                (row.serverHash ?? "—")
        });
        details.createDiv({ text: "Local · " + (row.localHash ?? "—") });
    }

    private async list(container: HTMLElement): Promise<void> {
        const entries = await this.client.recoveryEntries();
        container.createEl("h3", {
            text: "Local recovery · " + entries.length
        });
        if (!entries.length) {
            return;
        }

        container.createEl("p", {
            text: "Restoring creates a new file in your vault. It can sync to other devices."
        });

        for (const entry of entries) {
            const row = container.createDiv();
            const date = new Date(entry.timestamp).toLocaleString();
            row.createDiv({
                text: [entry.path, entry.reason, date].join(" · ")
            });
            const button = row.createEl("button", { text: "Restore a copy" });

            button.onclick = (): void => {
                button.disabled = true;
                void this.client
                    .restoreRecoveryCopy(entry.id)
                    .then((path) => {
                        new Notice("Restored as " + path);
                    })
                    .catch((error: unknown) => {
                        button.disabled = false;
                        new Notice(String(error));
                    });
            };
        }
    }
}
