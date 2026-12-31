import {
    foldable,
    foldedRanges,
    foldEffect,
    unfoldEffect,
    syntaxTree
} from "@codemirror/language";
import { searchPanelOpen } from "@codemirror/search";
import type { Range } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import {
    Decoration,
    ViewPlugin,
    WidgetType,
    type DecorationSet,
    type ViewUpdate
} from "@codemirror/view";

export const tasks = ViewPlugin.fromClass(
    class {
        public decorations: DecorationSet;

        public constructor(view: EditorView) {
            this.decorations = decorate(view);
        }

        public update(change: ViewUpdate): void {
            if (
                change.docChanged ||
                change.viewportChanged ||
                change.selectionSet ||
                foldedRanges(change.startState) !==
                    foldedRanges(change.state) ||
                change.focusChanged ||
                searchPanelOpen(change.startState) !==
                    searchPanelOpen(change.state) ||
                syntaxTree(change.startState) !== syntaxTree(change.state)
            ) {
                this.decorations = decorate(change.view);
            }
        }
    },
    { decorations: (value) => value.decorations }
);

class SectionToggle extends WidgetType {
    public constructor(private readonly collapsed: boolean) {
        super();
    }

    public override eq(other: SectionToggle): boolean {
        return this.collapsed === other.collapsed;
    }

    public toDOM(view: EditorView): HTMLElement {
        const button = document.createElement("button");
        button.className = "section-toggle";
        button.title = this.collapsed ? "Expand heading" : "Collapse heading";
        button.setAttribute("aria-label", button.title);
        button.setAttribute("aria-expanded", String(!this.collapsed));

        button.onmousedown = (e): void => {
            e.preventDefault();
        };

        button.onclick = (): void => {
            const line = view.state.doc.lineAt(view.posAtDOM(button));
            const range = foldable(view.state, line.from, line.to);

            if (range) {
                view.dispatch({
                    effects: (this.collapsed ? unfoldEffect : foldEffect).of(
                        range
                    ),
                    selection: { anchor: line.from }
                });
            }
        };

        return button;
    }
}

class Checkbox extends WidgetType {
    public constructor(public readonly checked: boolean) {
        super();
    }

    public override eq(other: Checkbox): boolean {
        return this.checked === other.checked;
    }

    public toDOM(view: EditorView): HTMLInputElement {
        const box = document.createElement("input");
        box.type = "checkbox";
        box.disabled = view.state.readOnly;
        box.checked = this.checked;

        box.setAttribute(
            "aria-label",
            this.checked ? "Mark task incomplete" : "Complete task"
        );

        box.onmousedown = (event): void => {
            event.preventDefault();
        };

        box.onchange = (): void => {
            const from = view.posAtDOM(box);

            view.dispatch({
                changes: {
                    from,
                    to: from + 3,
                    insert: box.checked ? "[x]" : "[ ]"
                },
                userEvent: "input"
            });
        };

        return box;
    }
}

function decorate(view: EditorView): DecorationSet {
    const marks: Range<Decoration>[] = [];
    const searching = searchPanelOpen(view.state);

    for (const { from, to } of view.visibleRanges) {
        syntaxTree(view.state).iterate({
            from,
            to,

            enter(node) {
                if (/^(?:ATX|Setext)Heading[1-6]$/u.test(node.name)) {
                    const line = view.state.doc.lineAt(node.from);
                    const range = foldable(view.state, line.from, line.to);

                    if (range) {
                        let collapsed = false;

                        foldedRanges(view.state).between(
                            range.from,
                            range.from,
                            (start) => {
                                collapsed ||= start === range.from;
                            }
                        );

                        marks.push(
                            Decoration.widget({
                                widget: new SectionToggle(collapsed),
                                side: -1
                            }).range(line.from)
                        );
                    }
                }

                const activeLine =
                    searching ||
                    (view.hasFocus &&
                        view.state.selection.ranges.some(
                            (range) =>
                                range.from <=
                                    view.state.doc.lineAt(node.to).to &&
                                range.to >=
                                    view.state.doc.lineAt(node.from).from
                        ));

                if (
                    !activeLine &&
                    [
                        "HeaderMark",
                        "EmphasisMark",
                        "CodeMark",
                        "StrikethroughMark"
                    ].includes(node.name)
                ) {
                    marks.push(
                        Decoration.replace({}).range(node.from, node.to)
                    );
                }

                if (node.name === "QuoteMark" && !activeLine) {
                    const space =
                        view.state.doc.sliceString(node.to, node.to + 1) ===
                        " ";

                    marks.push(
                        Decoration.replace({}).range(
                            node.from,
                            node.to + Number(space)
                        )
                    );
                }

                if (node.name === "Blockquote" && !searching) {
                    const { doc } = view.state;
                    const end = doc.lineAt(Math.min(to, node.to)).number;

                    for (
                        let n = doc.lineAt(Math.max(from, node.from)).number;
                        n <= end;
                        n++
                    ) {
                        const line = doc.line(n);

                        if (
                            !view.hasFocus ||
                            !view.state.selection.ranges.some(
                                (range) =>
                                    range.from <= line.to &&
                                    range.to >= line.from
                            )
                        ) {
                            marks.push(
                                Decoration.line({
                                    class: "md-blockquote"
                                }).range(line.from)
                            );
                        }
                    }
                }

                if (node.name === "FencedCode" || node.name === "Table") {
                    const { doc } = view.state;
                    const style = Decoration.line({
                        class:
                            node.name === "FencedCode"
                                ? "md-fence"
                                : "md-table-source"
                    });
                    const end = doc.lineAt(Math.min(to, node.to)).number;

                    for (
                        let n = doc.lineAt(Math.max(from, node.from)).number;
                        n <= end;
                        n++
                    ) {
                        marks.push(style.range(doc.line(n).from));
                    }

                    return false;
                }

                if (
                    node.name === "TaskMarker" &&
                    !searching &&
                    !(
                        view.hasFocus &&
                        view.state.selection.ranges.some(
                            (range) =>
                                range.from < node.to && range.to > node.from
                        )
                    )
                ) {
                    marks.push(
                        Decoration.replace({
                            widget: new Checkbox(
                                view.state
                                    .sliceDoc(node.from, node.to)
                                    .toLowerCase() === "[x]"
                            )
                        }).range(node.from, node.to)
                    );
                }

                return true;
            }
        });
    }

    return Decoration.set(marks, true);
}
