import { StateEffect, StateField, type Range } from "@codemirror/state";
import {
    Decoration,
    EditorView,
    WidgetType,
    type DecorationSet
} from "@codemirror/view";
import type { CursorSpan, MaybeOutdatedClientCursors } from "sync-client";

class RemoteCaret extends WidgetType {
    public constructor(
        public readonly label: string,
        public readonly color: string
    ) {
        super();
    }

    public override eq(other: RemoteCaret): boolean {
        return this.label === other.label && this.color === other.color;
    }

    public toDOM(): HTMLSpanElement {
        const caret = document.createElement("span");
        caret.className = "remote-caret";
        caret.style.setProperty("--cursor-color", this.color);
        caret.dataset.label = this.label;
        caret.title = this.label;
        caret.setAttribute("role", "img");
        caret.setAttribute("aria-label", this.label);

        return caret;
    }
}

function decorationsFor(
    { userName, deviceId }: MaybeOutdatedClientCursors,
    spans: CursorSpan[],
    length: number
): DecorationSet {
    // VaultLink device IDs contain a session UUID and platform. Other clients
    // may supply a device name directly.
    const device = /^vault-link\/\S+ \(([\da-f]{8})-[\da-f-]+; (.+)\)$/iu.exec(
        deviceId
    );
    const label =
        userName + " · " + (device ? device[2] + " " + device[1] : deviceId);
    let hash = 0;

    for (const ch of deviceId) {
        hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) | 0;
    }

    const color = `hsl(${(hash >>> 0) % 360} 62% 36%)`;
    const caret = new RemoteCaret(label, color);
    const ranges: Range<Decoration>[] = [];

    for (const { start, end } of spans) {
        const from = Math.min(start, end, length);
        const to = Math.min(Math.max(start, end), length);

        if (from < to) {
            ranges.push(
                Decoration.mark({
                    class: "remote-selection",
                    attributes: { style: `--cursor-color: ${color}` }
                }).range(from, to)
            );
        }

        ranges.push(Decoration.widget({ widget: caret, side: 1 }).range(to));
    }

    return Decoration.set(ranges, true);
}

export const setRemoteCursors = StateEffect.define<{
    path: string;
    offset: number;
    clients: MaybeOutdatedClientCursors[];
    localEdits: boolean;
}>();

export const remoteCursors = StateField.define<Map<string, DecorationSet>>({
    create: () => new Map(),

    update(previous, tr) {
        if (tr.docChanged) {
            previous = new Map(
                Array.from(previous, ([id, set]) => [id, set.map(tr.changes)])
            );
        }

        for (const effect of tr.effects) {
            if (!effect.is(setRemoteCursors)) {
                continue;
            }

            const next = new Map<string, DecorationSet>();

            for (const client of effect.value.clients) {
                const doc = client.documentsWithCursors.find(
                    (candidate) => candidate.relativePath === effect.value.path
                );

                if (!doc || doc.cursors.length === 0) {
                    continue;
                }

                // While versions diverge, retain the positions mapped through local edits.
                const mapped = previous.get(client.deviceId);
                const { offset } = effect.value;
                const spans = doc.cursors
                    .filter(({ start, end }) => Math.max(start, end) >= offset)
                    .map(({ start, end }) => ({
                        start: Math.max(0, start - offset),
                        end: Math.max(0, end - offset)
                    }));

                next.set(
                    client.deviceId,
                    (client.isOutdated || effect.value.localEdits) &&
                        mapped &&
                        mapped.size > 0
                        ? mapped
                        : decorationsFor(client, spans, tr.newDoc.length)
                );
            }

            previous = next;
        }

        return previous;
    },

    provide: (field) =>
        EditorView.decorations.computeN([field], (state) =>
            Array.from(state.field(field).values())
        )
});
