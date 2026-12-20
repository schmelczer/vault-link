import type { Range } from "@codemirror/state";
import { RangeSet, StateEffect } from "@codemirror/state";
import { ViewPlugin, Decoration } from "@codemirror/view";

import type {
    PluginValue,
    DecorationSet,
    EditorView,
    ViewUpdate
} from "@codemirror/view";
import { RemoteCursorWidget } from "./remote-cursor-widget";
import type { RelativePath, UserId } from "sync-client";
import type { CursorSpan, MaybeOutdatedClientCursors } from "sync-client";
import { getRandomColor } from "../../utils/editor-utils";
import type { App } from "obsidian";
import { MarkdownView } from "obsidian";

const forceUpdate = StateEffect.define();

interface RemoteCursor {
    name: UserId;
    path: string;
    span: CursorSpan;
    deviceId: string;
}

export class RemoteCursorsPluginValue implements PluginValue {
    private static cursors: RemoteCursor[] = [];
    private static app?: App;

    public decorations: DecorationSet = RangeSet.of([]);

    // Each split receives its own CodeMirror transactions for the same file.
    private positions = new Map<RemoteCursor, CursorSpan>();
    private path: string | undefined;

    public static setCursors(
        clients: MaybeOutdatedClientCursors[],
        app: App
    ): void {
        RemoteCursorsPluginValue.app = app;

        RemoteCursorsPluginValue.cursors = [
            ...RemoteCursorsPluginValue.cursors.filter(({ deviceId }) =>
                clients.some(
                    (client) =>
                        client.deviceId === deviceId && client.isOutdated
                )
            ),
            ...clients
                .filter(
                    ({ isOutdated, deviceId }) =>
                        !isOutdated ||
                        RemoteCursorsPluginValue.cursors.every(
                            (c) => deviceId !== c.deviceId
                        )
                )
                .flatMap((client) => {
                    const clientCursors = client.documentsWithCursors;

                    return clientCursors.flatMap((cursor) =>
                        cursor.cursors.map((span) => ({
                            name: client.userName,
                            path: cursor.relativePath,
                            deviceId: client.deviceId,
                            span: { ...span }
                        }))
                    );
                })
        ];

        app.workspace
            .getLeavesOfType("markdown")
            .map((leaf) => leaf.view)
            .filter((view) => view instanceof MarkdownView)
            .forEach((view) => {
                // @ts-expect-error, not typed
                // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
                const editor = view.editor.cm as EditorView;

                editor.dispatch({
                    effects: [forceUpdate.of(null)]
                });
            });
    }

    private static findFileForEditor(
        editor: EditorView
    ): RelativePath | undefined {
        for (const leaf of RemoteCursorsPluginValue.app?.workspace.getLeavesOfType(
            "markdown"
        ) ?? []) {
            const { view } = leaf;

            // @ts-expect-error Obsidian exposes the CodeMirror view on the editor.
            if (view instanceof MarkdownView && view.editor.cm === editor) {
                return view.file?.path;
            }
        }

        return undefined;
    }

    public update(update: ViewUpdate): void {
        const path = RemoteCursorsPluginValue.findFileForEditor(update.view);
        const positions = new Map<RemoteCursor, CursorSpan>();
        const decorations: Range<Decoration>[] = [];

        for (const cursor of RemoteCursorsPluginValue.cursors) {
            if (cursor.path !== path) {
                continue;
            }

            const previous =
                this.path === path ? this.positions.get(cursor) : undefined;
            const { length } = update.state.doc;
            const start = previous
                ? update.changes.mapPos(previous.start, 1)
                : Math.min(cursor.span.start, length);
            const end = previous
                ? update.changes.mapPos(previous.end, 1)
                : Math.min(cursor.span.end, length);

            positions.set(cursor, { start, end });

            const color = getRandomColor(cursor.name);

            if (start < end) {
                decorations.push(
                    Decoration.mark({
                        attributes: { style: `background-color: ${color};` }
                    }).range(start, end)
                );
            }

            decorations.push(
                Decoration.widget({
                    side: end > start ? -1 : 1,
                    widget: new RemoteCursorWidget(color, cursor.name)
                }).range(end)
            );
        }

        this.path = path;
        this.positions = positions;
        this.decorations = Decoration.set(decorations, true);
    }
}

export const remoteCursorsPlugin = ViewPlugin.fromClass(
    RemoteCursorsPluginValue,
    {
        decorations: (v) => v.decorations
    }
);
