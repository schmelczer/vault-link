import "./editor-sync.scss";

import { ViewPlugin, type EditorView } from "@codemirror/view";
import { editorInfoField, setIcon, TFile } from "obsidian";
import {
    DocumentSyncStatus,
    type CursorSpan,
    type MaybeOutdatedClientCursors,
    type SyncClient
} from "sync-client";
import { FileChanges } from "../utils/editor-utils";
import type VaultLinkPlugin from "../vault-link-plugin";
import { remoteCursors, refreshCursors } from "./cursors/remote-cursors-plugin";
import { remoteCursorsTheme } from "./cursors/remote-cursor-theme";
import { explorerCursors } from "./cursors/file-explorer";
import { HistoryView } from "./history/history-view";

export function registerEditorSync(
    plugin: VaultLinkPlugin,
    client: SyncClient
): void {
    const editors = new Map<EditorView, () => void>();
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    let disposed = false;
    let clients: MaybeOutdatedClientCursors[] = [];
    const renderExplorer = explorerCursors(plugin.app);
    let scheduled = false;

    // File notifications can arrive during a CodeMirror transaction.
    function scheduleCursors(): void {
        if (scheduled || disposed) {
            return;
        }

        scheduled = true;

        queueMicrotask(() => {
            scheduled = false;

            if (disposed) {
                return;
            }

            for (const view of editors.keys()) {
                view.dispatch({ effects: refreshCursors.of(null) });
            }

            renderExplorer(clients);
        });
    }

    function publishSelections(): void {
        timer = undefined;
        const cursors = new Map<string, CursorSpan[]>();

        for (const view of editors.keys()) {
            const path = filePath(view);

            // One selection set per file, preferring the focused split.
            if (path !== undefined && (view.hasFocus || !cursors.has(path))) {
                cursors.set(
                    path,
                    view.state.selection.ranges.map(({ from, to }) => ({
                        start: from,
                        end: to
                    }))
                );
            }
        }

        client.updateLocalCursors(Object.fromEntries(cursors));
    }

    function selectionsChanged(): void {
        if (!disposed) {
            timer ??= setTimeout(publishSelections, 50);
        }
    }

    function refresh(): void {
        for (const update of editors.values()) {
            update();
        }
    }

    plugin.registerEditorExtension(
        ViewPlugin.define((view) => {
            const badge = view.dom.createDiv({ cls: "vault-link-sync-status" });
            badge.createSpan({ text: "VaultLink sync state" });
            const icon = badge.createDiv({ cls: "icon" });
            badge.onclick = async (): Promise<void> =>
                plugin.activateView(HistoryView.TYPE);

            let path: string | undefined = undefined;
            let status: DocumentSyncStatus | undefined = undefined;

            function updateStatus(): void {
                const next = filePath(view);

                if (next !== path) {
                    path = next;
                    selectionsChanged();

                    if (clients.length) {
                        scheduleCursors();
                    }
                }

                const current =
                    path !== undefined
                        ? client.getDocumentSyncingStatus(path)
                        : DocumentSyncStatus.SYNCING_IS_DISABLED;

                if (current === status) {
                    return;
                }

                status = current;
                badge.hidden =
                    status === DocumentSyncStatus.SYNCING_IS_DISABLED ||
                    status === DocumentSyncStatus.EXCLUDED;
                const syncing = status === DocumentSyncStatus.SYNCING;

                const waiting =
                    status === DocumentSyncStatus.AWAITING_CONFIRMATION;
                badge.title = waiting
                    ? "Waiting for the server to confirm an earlier change"
                    : "";
                badge.classList.toggle("loading", syncing);
                setIcon(
                    icon,
                    waiting ? "clock" : syncing ? "loader" : "circle-check"
                );
            }

            editors.set(view, updateStatus);
            updateStatus();

            return {
                update(update): void {
                    if (path !== filePath(view)) {
                        updateStatus();
                    }

                    if (
                        update.docChanged ||
                        update.selectionSet ||
                        update.focusChanged
                    ) {
                        selectionsChanged();
                    }
                },

                destroy(): void {
                    badge.remove();
                    editors.delete(view);
                    selectionsChanged();
                }
            };
        })
    );

    plugin.registerEditorExtension([
        remoteCursorsTheme,
        remoteCursors(() => clients)
    ]);
    plugin.register(
        client.onRemoteCursorsUpdated.add((next) => {
            clients = next;
            scheduleCursors();
        })
    );

    plugin.register(client.onSettingsChanged.add(refresh));
    plugin.register(client.onSyncStateChanged.add(refresh));
    plugin.register(client.onSyncAttemptStatusChanged.add(refresh));
    plugin.registerEvent(plugin.app.workspace.on("file-open", refresh));
    plugin.registerEvent(
        plugin.app.workspace.on("layout-change", () => {
            renderExplorer(clients);
        })
    );

    registerFileChanges(plugin, client, refresh);

    plugin.register(() => {
        disposed = true;
        clearTimeout(timer);
        editors.clear();
        renderExplorer([]);
    });
}

function filePath(view: EditorView): string | undefined {
    return view.state.field(editorInfoField, false)?.file?.path;
}

function registerFileChanges(
    plugin: VaultLinkPlugin,
    client: SyncClient,
    refresh: () => void
): void {
    const changes = new FileChanges((paths) => {
        client.syncLocallyUpdatedFiles(paths);
        refresh();
    });

    plugin.register(() => {
        changes.dispose();
    });

    const { workspace, vault } = plugin.app;

    plugin.registerEvent(
        workspace.on("editor-change", (_, { file }) => {
            if (file) {
                changes.add(file.path);
            }
        })
    );

    plugin.registerEvent(
        vault.on("create", (file) => {
            changes.add(file.path);
        })
    );

    plugin.registerEvent(
        vault.on("modify", (file) => {
            if (file instanceof TFile) {
                changes.add(file.path);
            }
        })
    );

    plugin.registerEvent(
        vault.on("delete", (file) => {
            changes.add(file.path);
        })
    );

    // Keep the two paths of a rename together.
    plugin.registerEvent(
        vault.on("rename", (file, oldPath) => {
            client.syncLocallyUpdatedFiles([oldPath, file.path]);
            refresh();
        })
    );
}
