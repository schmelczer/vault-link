import type {
    CompletionContext,
    CompletionResult
} from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { searchPanelOpen } from "@codemirror/search";
import {
    StateEffect,
    StateField,
    type EditorState,
    type Range
} from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { resolveHref } from "./links";
import { mimeFor } from "./files";
import type { Entry } from "./storage";
import type { Workspace } from "./workspace.svelte";
import { Rule, linkWidget, type Links } from "./preview-links";
import { Table } from "./preview-table";

const setLinks = StateEffect.define<Links>();

export function noteLinks(
    workspace: Workspace,
    note: Pick<Entry, "path" | "id">,
    actions: Pick<Links, "open" | "create" | "enlarge">
): StateEffect<Links> {
    const { db: vault, wiki: index } = workspace;
    const { path } = note;

    return setLinks.of({
        ...actions,
        noteId: note.id,

        resolve(href, internal) {
            const target = internal
                ? index.resolve(path, href)
                : resolveHref(path, href);

            return target !== undefined
                ? vault.entryAtPath(target)?.id
                : undefined;
        },

        ambiguous: (href) => index.ambiguous(href),
        choices: (imagesOnly) => index.suggestions(path, imagesOnly),

        async image(id) {
            const entry = vault.entry(id);
            if (!entry || !mimeFor(entry.path).startsWith("image/")) {
                return;
            }

            return (await vault.snapshot(id))?.blob;
        }
    });
}

const focus = StateEffect.define<boolean>();

interface PreviewState {
    links: Links | undefined;
    focused: boolean;
    all: DecorationSet;
    visible: DecorationSet;
}

const field = StateField.define<PreviewState>({
    create: () => ({
        links: undefined,
        focused: false,
        all: Decoration.none,
        visible: Decoration.none
    }),

    update(previous, tr) {
        let { links, focused, all } = previous;

        for (const effect of tr.effects) {
            if (effect.is(setLinks)) {
                links = effect.value;
            } else if (effect.is(focus)) {
                focused = effect.value;
            }
        }

        if (
            links &&
            (links !== previous.links ||
                tr.docChanged ||
                syntaxTree(tr.state) !== syntaxTree(tr.startState))
        ) {
            all = previews(tr.state, links);
        }

        if (
            links === previous.links &&
            all === previous.all &&
            focused === previous.focused &&
            !tr.selection &&
            searchPanelOpen(tr.state) === searchPanelOpen(tr.startState)
        ) {
            return previous;
        }

        const visible = searchPanelOpen(tr.state)
            ? Decoration.none
            : !focused
              ? all
              : all.update({
                    // The caret lands just after a pasted table or inline link.
                    // Keep it rendered until the selection enters the markup.
                    filter: (from, to) =>
                        !tr.newSelection.ranges.some(
                            (range) => range.from < to && range.to > from
                        )
                });

        return { links, focused, all, visible };
    },

    provide: (f) => EditorView.decorations.from(f, (state) => state.visible)
});

export const markdownPreviews = [
    EditorView.focusChangeEffect.of((_, focusing) => focus.of(focusing)),
    field
];

export function completeWiki(
    context: CompletionContext
): CompletionResult | null {
    const match = context.matchBefore(/!?\[\[[^[\]#|\n]*$/u);

    if (
        !match ||
        context.state.sliceDoc(Math.max(0, match.from - 1), match.from) === "\\"
    ) {
        return null;
    }

    const { state } = context;

    for (
        let node: SyntaxNode | null = syntaxTree(state).resolve(
            context.pos,
            -1
        );
        node;
        node = node.parent
    ) {
        if (
            [
                "FencedCode",
                "CodeBlock",
                "InlineCode",
                "LinkReference",
                "HTMLBlock"
            ].includes(node.name)
        ) {
            return null;
        }
    }

    const images = match.text.startsWith("!");
    const options = state.field(field).links?.choices(images) ?? [];

    return {
        from: match.from + (images ? 3 : 2),
        validFor: /^[^[\]#|\n]*$/u,
        options: options.map(({ label, detail, href }) => ({
            label,
            detail,

            apply(view: EditorView, _, from: number, to: number): void {
                const after = view.state.sliceDoc(
                    to,
                    view.state.doc.lineAt(to).to
                );
                const tail = /^[^[\]#|]*((?:[|#][^[\]]*)?\]\])/u.exec(after);
                const insert = href + (tail?.[1] ?? "]]");

                view.dispatch({
                    changes: { from, to: to + (tail?.[0].length ?? 0), insert },
                    selection: { anchor: from + insert.length },
                    userEvent: "input.complete"
                });
            }
        }))
    };
}

// Block widgets must come from editor state, before CodeMirror measures the viewport.
function previews(state: EditorState, links: Links): DecorationSet {
    const ranges: Range<Decoration>[] = [];
    let tableIndex = 0;

    syntaxTree(state).iterate({
        enter(node) {
            if (
                [
                    "FencedCode",
                    "CodeBlock",
                    "InlineCode",
                    "LinkReference",
                    "HTMLBlock"
                ].includes(node.name)
            ) {
                return false;
            }

            if (node.name === "Table") {
                const widget = new Table(
                    node.node,
                    state.doc,
                    links,
                    tableIndex++
                );

                ranges.push(
                    Decoration.replace({ widget, block: true }).range(
                        node.from,
                        node.to
                    )
                );

                return false;
            }

            if (node.name === "HorizontalRule") {
                ranges.push(
                    Decoration.replace({ widget: new Rule() }).range(
                        node.from,
                        node.to
                    )
                );

                return false;
            }

            if (
                [
                    "WikiLink",
                    "WikiEmbed",
                    "Image",
                    "Link",
                    "URL",
                    "Autolink"
                ].includes(node.name)
            ) {
                const widget = linkWidget(node.node, state.doc, links);
                if (widget) {
                    ranges.push(
                        Decoration.replace({ widget }).range(node.from, node.to)
                    );
                }

                return false;
            }

            return true;
        }
    });

    return Decoration.set(ranges);
}
