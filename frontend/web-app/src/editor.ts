import { mount, unmount } from "svelte";
import FindPanel from "./FindPanel.svelte";
import { languages } from "@codemirror/language-data";
import {
    autocompletion,
    completionKeymap,
    type CompletionResult,
    type CompletionContext
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
    deleteMarkupBackward,
    insertNewlineContinueMarkupCommand,
    markdown,
    markdownLanguage
} from "@codemirror/lang-markdown";
import {
    codeFolding,
    foldable,
    foldedRanges,
    foldEffect,
    unfoldEffect,
    HighlightStyle,
    LanguageDescription,
    syntaxHighlighting,
    syntaxTree
} from "@codemirror/language";
import { search, searchKeymap, searchPanelOpen } from "@codemirror/search";
import {
    Annotation,
    Compartment,
    type EditorSelection,
    EditorState,
    Prec,
    Text,
    Transaction,
    type Range
} from "@codemirror/state";
import {
    Decoration,
    EditorView,
    keymap,
    placeholder,
    ViewPlugin,
    WidgetType,
    type DecorationSet,
    type Panel,
    type ViewUpdate
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { Entry, Vault } from "./storage";
import { wikiSyntax, WikiIndex } from "./links";
import { completeWiki, markdownPreviews, noteLinks } from "./previews";
import { emptyTable, sheetAsTable } from "./table-tools";
import { remoteCursors } from "./cursors";

const lineEnding = new Compartment();

const separator = (text: string): "\r\n" | "\n" =>
    text.includes("\r\n") && !/(?<!\r)\n/u.test(text) ? "\r\n" : "\n";

const incoming = Annotation.define<boolean>();

const styles = HighlightStyle.define([
    { tag: tags.heading1, class: "md-h1" },
    { tag: tags.heading2, class: "md-h2" },
    { tag: tags.heading, class: "md-heading" },
    { tag: tags.strong, fontWeight: "700" },
    { tag: tags.emphasis, fontStyle: "italic" },
    { tag: tags.link, class: "md-link" },
    { tag: tags.url, class: "md-link" },
    { tag: tags.processingInstruction, class: "md-mark" },
    { tag: tags.monospace, class: "md-code" },
    { tag: tags.quote, class: "md-quote" },
    {
        tag: [tags.keyword, tags.modifier, tags.operatorKeyword],
        class: "code-keyword"
    },
    {
        tag: [tags.string, tags.regexp, tags.attributeValue],
        class: "code-string"
    },
    {
        tag: [tags.number, tags.bool, tags.null, tags.atom],
        class: "code-literal"
    },
    {
        tag: [
            tags.typeName,
            tags.className,
            tags.tagName,
            tags.function(tags.variableName)
        ],
        class: "code-name"
    },
    { tag: [tags.propertyName, tags.attributeName], class: "code-property" },
    { tag: tags.comment, class: "code-comment" }
]);

const commands = [
    { label: "Heading", detail: "#", apply: "# " },
    { label: "Subheading", detail: "##", apply: "## " },
    { label: "Task", detail: "- [ ]", apply: "- [ ] " },
    { label: "Bullet list", detail: "–", apply: "- " },
    { label: "Numbered list", detail: "1.", apply: "1. " },
    { label: "Table", detail: "2 × 2", apply: emptyTable + "\n\n" },
    { label: "Quote", detail: ">", apply: "> " }
];

function slash(context: CompletionContext): CompletionResult | null {
    const m = context.matchBefore(/^\s*\/[\w ]*$/u);
    if (!m) {
        return null;
    }

    const from = m.from + m.text.indexOf("/");

    return {
        from,
        filter: false,
        options: commands.filter((c) =>
            c.label
                .toLowerCase()
                .includes(m.text.trimStart().slice(1).toLowerCase())
        )
    };
}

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

const tasks = ViewPlugin.fromClass(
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

export function insertTable(view: EditorView): void {
    const { from, to } = view.state.selection.main;
    const before = view.state.doc.lineAt(from).from === from ? "" : "\n\n";
    const table = before + emptyTable + "\n\n";

    view.dispatch({
        changes: {
            from,
            to,
            insert: table.replaceAll("\n", view.state.lineBreak)
        },
        selection: { anchor: from + table.length },
        userEvent: "input.table",
        scrollIntoView: true
    });
    view.focus();
}

export function format(view: EditorView, command: Format): void {
    const { from, to } = view.state.selection.main;

    if (command === "bold" || command === "italic") {
        const mark = command === "bold" ? "**" : "*";

        if (
            from >= mark.length &&
            view.state.sliceDoc(from - mark.length, from) === mark &&
            view.state.sliceDoc(to, to + mark.length) === mark
        ) {
            view.dispatch({
                changes: [
                    { from: from - mark.length, to: from },
                    { from: to, to: to + mark.length }
                ],
                selection: {
                    anchor: from - mark.length,
                    head: to - mark.length
                },
                userEvent: "input"
            });
            view.focus();

            return;
        }

        view.dispatch({
            changes: {
                from,
                to,
                insert: mark + view.state.sliceDoc(from, to) + mark
            },
            selection: { anchor: from + mark.length, head: to + mark.length },
            userEvent: "input"
        });
    } else {
        const start = view.state.doc.lineAt(from).number;
        const end = view.state.doc.lineAt(to).number;
        const prefix = { heading: "## ", task: "- [ ] ", bullet: "- " }[
            command
        ];
        const changes = [];

        for (let n = start; n <= end; n++) {
            const line = view.state.doc.line(n);

            changes.push(
                line.text.startsWith(prefix)
                    ? {
                          from: line.from,
                          to: line.from + prefix.length,
                          insert: ""
                      }
                    : { from: line.from, insert: prefix }
            );
        }

        const set = view.state.changes(changes);

        view.dispatch({
            changes: set,
            selection: view.state.selection.map(set, 1),
            userEvent: "input"
        });
    }

    view.focus();
}

function findPanel(view: EditorView): Panel {
    const dom = document.createElement("div");
    const panel = mount<
        { view: EditorView },
        {
            keydown: (event: KeyboardEvent) => void;
            update: (update: ViewUpdate) => void;
        }
    >(FindPanel, { target: dom, props: { view } });

    dom.onkeydown = panel.keydown;

    return {
        dom,
        top: true,

        mount(): void {
            const field = dom.querySelector("input");
            field?.setAttribute("main-field", "true");
            field?.select();
        },

        update: panel.update,

        destroy(): void {
            void unmount(panel);
        }
    };
}

const markdownSupport = markdown({
    base: markdownLanguage,
    addKeymap: false,
    codeLanguages: (name) =>
        LanguageDescription.matchLanguageName(languages, name, false) ??
        LanguageDescription.matchFilename(
            languages,
            "file." + name.toLowerCase()
        ),
    extensions: wikiSyntax
});

export function previewNote(
    parent: HTMLElement,
    text: string,
    entry: Entry,
    db: Vault,
    open: (id: string) => void
): EditorView {
    const files = new Map(db.files.map((file) => [file.path, file]));
    const view = new EditorView({
        parent,
        state: EditorState.create({
            doc: text,
            extensions: [
                EditorView.editable.of(false),
                EditorState.readOnly.of(true),
                EditorState.changeFilter.of(() => false),
                markdownSupport,
                syntaxHighlighting(styles),
                codeFolding(),
                tasks,
                markdownPreviews,
                EditorView.lineWrapping
            ]
        })
    });

    view.dispatch({
        effects: noteLinks(db, entry, files, new WikiIndex(files.keys()), {
            open
        })
    });

    return view;
}

export function createEditor(
    parent: HTMLElement,
    text: string,
    change: (read: () => string) => void,
    selectionChanged: (selection: EditorSelection) => void
): EditorView {
    return new EditorView({
        parent,
        state: EditorState.create({
            doc: text,
            extensions: [
                lineEnding.of(EditorState.lineSeparator.of(separator(text))),
                // CodeMirror splits pasted strings on the configured separator only.
                EditorView.clipboardInputFilter.of((input, state) => {
                    const line = state.doc.lineAt(state.selection.main.from);
                    const block = syntaxTree(state).resolve(line.from);
                    const sheet =
                        !line.text.trim() && block.name === "Document"
                            ? sheetAsTable(input)
                            : undefined;

                    return (sheet ?? input).replaceAll(
                        /\r\n?|\n/gu,
                        state.lineBreak
                    );
                }),
                EditorView.contentAttributes.of({
                    "aria-label": "Note body",
                    spellcheck: "true",
                    autocapitalize: "sentences"
                }),
                history(),
                markdownSupport,
                Prec.high(
                    keymap.of([
                        {
                            key: "Enter",
                            run: insertNewlineContinueMarkupCommand({
                                nonTightLists: false
                            })
                        },
                        { key: "Backspace", run: deleteMarkupBackward }
                    ])
                ),
                codeFolding(),
                syntaxHighlighting(styles),
                tasks,
                markdownPreviews,
                remoteCursors,
                EditorView.lineWrapping,
                placeholder("Start writing, or type / for formatting…"),
                search({
                    top: true,
                    createPanel: findPanel,
                    scrollToMatch: (range) =>
                        EditorView.scrollIntoView(range, { y: "center" })
                }),
                EditorState.allowMultipleSelections.of(true),
                autocompletion({
                    override: [completeWiki, slash],
                    icons: false
                }),
                Prec.highest(keymap.of(completionKeymap)),
                keymap.of([
                    {
                        key: "Mod-b",
                        run: (view): true => {
                            format(view, "bold");
                            return true;
                        }
                    },
                    {
                        key: "Mod-i",
                        run: (view): true => {
                            format(view, "italic");
                            return true;
                        }
                    },
                    ...defaultKeymap,
                    ...historyKeymap,
                    ...searchKeymap
                ]),
                EditorView.updateListener.of((update) => {
                    if (
                        update.docChanged &&
                        !update.transactions.some(
                            (tr) => tr.annotation(incoming) ?? false
                        )
                    ) {
                        const { state } = update;
                        change(() => state.sliceDoc());
                    }

                    if (update.selectionSet || update.docChanged) {
                        selectionChanged(update.state.selection);
                    }
                })
            ]
        })
    });
}

// Map the selection across incoming edits by leaving the shared prefix and suffix untouched.
export function applyIncoming(view: EditorView, next: string): void {
    const current = view.state.doc.toString();
    const eol = separator(next);
    const normalized = next.split(eol).join("\n");

    if (current === normalized && view.state.lineBreak === eol) {
        return;
    }

    let start = 0,
        a = current.length,
        b = normalized.length;

    while (start < a && start < b && current[start] === normalized[start]) {
        start++;
    }

    while (a > start && b > start && current[a - 1] === normalized[b - 1]) {
        a--;
        b--;
    }

    view.dispatch({
        changes: {
            from: start,
            to: a,
            insert: Text.of(normalized.slice(start, b).split("\n"))
        },
        effects: lineEnding.reconfigure(EditorState.lineSeparator.of(eol)),
        annotations: [incoming.of(true), Transaction.addToHistory.of(false)]
    });
}

export type Format = "bold" | "italic" | "heading" | "task" | "bullet";
