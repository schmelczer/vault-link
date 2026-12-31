import { StateEffect, StateField, type Range } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import type { MaybeOutdatedClientCursors } from "sync-client";
import { getRandomColor } from "../../utils/editor-utils";
import { RemoteCursorWidget } from "./remote-cursor-widget";

export const refreshCursors = StateEffect.define();

interface RemoteSelections {
    path: string | undefined;
    devices: Map<string, DecorationSet>;
}

export function remoteCursors(
    clients: () => readonly MaybeOutdatedClientCursors[]
): StateField<RemoteSelections> {
    return StateField.define<RemoteSelections>({
        create(state) {
            return selections(
                clients(),
                state.field(editorInfoField, false)?.file?.path,
                state.doc.length
            );
        },

        update(value, tr) {
            const path = tr.state.field(editorInfoField, false)?.file?.path;

            if (path !== value.path) {
                return selections(clients(), path, tr.newDoc.length);
            }

            if (tr.docChanged && value.devices.size) {
                const devices = new Map<string, DecorationSet>();

                for (const [id, set] of value.devices) {
                    devices.set(id, set.map(tr.changes));
                }

                value = { path, devices };
            }

            return tr.effects.some((effect) => effect.is(refreshCursors))
                ? selections(clients(), path, tr.newDoc.length, value.devices)
                : value;
        },

        provide: (field) =>
            EditorView.decorations.computeN([field], (state) =>
                Array.from(state.field(field).devices.values())
            )
    });
}

function selections(
    clients: readonly MaybeOutdatedClientCursors[],
    path: string | undefined,
    length: number,
    previous?: Map<string, DecorationSet>
): RemoteSelections {
    const devices = new Map<string, DecorationSet>();

    for (const client of clients) {
        const doc = client.documentsWithCursors.find(
            (item) => item.relativePath === path
        );

        if (!doc || doc.cursors.length === 0) {
            continue;
        }

        // Keep this split's mapped positions while its version diverges.
        const mapped = previous?.get(client.deviceId);

        if (
            (client.isOutdated || doc.isOutdated === true) &&
            mapped &&
            mapped.size > 0
        ) {
            devices.set(client.deviceId, mapped);
            continue;
        }

        const color = getRandomColor(client.userName);
        const widget = new RemoteCursorWidget(color, client.userName);
        const ranges: Range<Decoration>[] = [];

        for (const span of doc.cursors) {
            const start = Math.min(span.start, length);
            const end = Math.min(span.end, length);

            if (start < end) {
                ranges.push(
                    Decoration.mark({
                        inclusiveEnd: true,
                        attributes: { style: `background-color: ${color};` }
                    }).range(start, end)
                );
            }

            ranges.push(Decoration.widget({ side: 1, widget }).range(end));
        }

        devices.set(client.deviceId, Decoration.set(ranges, true));
    }

    return { path, devices };
}
