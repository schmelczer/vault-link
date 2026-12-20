import "./file-explorer.scss";

import type { App } from "obsidian";
import type { MaybeOutdatedClientCursors } from "sync-client";
import { getRandomColor } from "../../utils/editor-utils";

const REMOTE_USER_CONTAINER_CLASS = "remote-users";

export function renderCursorsInFileExplorer(
    cursors: MaybeOutdatedClientCursors[],
    app: App
): void {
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

    const items: [string, unknown][] = Object.entries(view.fileItems);
    const elementType =
        view.containerEl.ownerDocument.defaultView?.Element ?? Element;

    for (const [key, item] of items) {
        if (
            item === null ||
            typeof item !== "object" ||
            !("el" in item) ||
            !(item.el instanceof elementType)
        ) {
            continue;
        }

        const element = item.el.querySelector(".tree-item-self");

        const customElement = createDiv(
            {
                cls: REMOTE_USER_CONTAINER_CLASS
            },
            (parent) => {
                cursors.forEach((cursor) => {
                    cursor.documentsWithCursors.forEach((document) => {
                        if (document.relativePath.startsWith(key)) {
                            parent.appendChild(
                                createSpan({
                                    text: cursor.userName,
                                    attr: {
                                        style: `border-color: ${getRandomColor(cursor.userName)}`
                                    }
                                })
                            );
                        }
                    });
                });
            }
        );

        element?.querySelector("." + REMOTE_USER_CONTAINER_CLASS)?.remove();
        element?.appendChild(customElement);
    }
}
