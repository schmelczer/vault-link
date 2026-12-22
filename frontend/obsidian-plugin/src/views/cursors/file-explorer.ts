import "./file-explorer.scss";

import type { App } from "obsidian";
import type { MaybeOutdatedClientCursors } from "sync-client";
import { getRandomColor } from "../../utils/editor-utils";

export function usersByPath(
    clients: readonly MaybeOutdatedClientCursors[]
): Map<string, Set<string>> {
    const users = new Map<string, Set<string>>();

    for (const { userName, documentsWithCursors } of clients) {
        for (const { relativePath } of documentsWithCursors) {
            let path = relativePath;

            while (path) {
                const names = users.get(path) ?? new Set<string>();

                if (names.has(userName)) {
                    break;
                }

                names.add(userName);
                users.set(path, names);
                path = path.slice(0, Math.max(0, path.lastIndexOf("/")));
            }
        }
    }

    return users;
}

export function explorerCursors(
    app: App
): (clients: readonly MaybeOutdatedClientCursors[]) => void {
    const indicators = new Map<string, HTMLElement>();

    return (clients) => {
        const users = usersByPath(clients);

        for (const [path, indicator] of indicators) {
            if (!users.has(path) || !indicator.isConnected) {
                indicator.remove();
                indicators.delete(path);
            }
        }

        if (!users.size) {
            return;
        }

        const [explorer] = app.workspace.getLeavesOfType("file-explorer");
        const view = explorer?.view;

        // Obsidian exposes fileItems only on its internal file explorer view.
        if (
            !view ||
            !("fileItems" in view) ||
            view.fileItems === null ||
            typeof view.fileItems !== "object"
        ) {
            return;
        }

        const elementType =
            view.containerEl.ownerDocument.defaultView?.Element ?? Element;

        for (const [path, names] of users) {
            const item: unknown = Reflect.get(view.fileItems, path);

            if (
                item === null ||
                typeof item !== "object" ||
                !("el" in item) ||
                !(item.el instanceof elementType)
            ) {
                continue;
            }

            const row = item.el.querySelector<HTMLElement>(".tree-item-self");

            if (!row) {
                continue;
            }

            const label = [...names].join("\n");
            const old = indicators.get(path);

            if (old?.parentElement === row && old.title === label) {
                continue;
            }

            old?.remove();
            const indicator = row.createDiv({ cls: "remote-users" });
            indicator.title = label;

            for (const name of names) {
                const span = indicator.createSpan({ text: name });
                span.style.borderColor = getRandomColor(name);
            }

            indicators.set(path, indicator);
        }
    };
}
