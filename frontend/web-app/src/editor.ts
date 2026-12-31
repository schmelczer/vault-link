import { mount, unmount } from "svelte";
import FindPanel from "./FindPanel.svelte";
import { languages } from "@codemirror/language-data";
import { autocompletion, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
    deleteMarkupBackward,
    insertNewlineContinueMarkupCommand,
    markdown,
    markdownLanguage
} from "@codemirror/lang-markdown";
import {
    codeFolding,
    HighlightStyle,
    LanguageDescription,
    syntaxHighlighting,
    syntaxTree
} from "@codemirror/language";
import { search, searchKeymap } from "@codemirror/search";
import {
    Annotation,
    Compartment,
    type EditorSelection,
    EditorState,
    Prec,
    Text,
    Transaction
} from "@codemirror/state";
import {
    EditorView,
    keymap,
    placeholder,
    type Panel,
    type ViewUpdate
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { Entry } from "./storage";
import type { Workspace } from "./workspace.svelte";
import { wikiSyntax } from "./links";
import { completeWiki, markdownPreviews, noteLinks } from "./previews";
import { sheetAsTable } from "./table-tools";
import { remoteCursors } from "./cursors";
import { tasks } from "./editor-decorations";
import { format, slash } from "./editor-commands";

const lineEnding = new Compartment();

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

const markdownExtensions = [
    markdownSupport,
    syntaxHighlighting(styles),
    codeFolding(),
    tasks,
    markdownPreviews,
    EditorView.lineWrapping
];

export function previewNote(
    parent: HTMLElement,
    text: string,
    entry: Entry,
    workspace: Workspace,
    open: (id: string) => void
): EditorView {
    const view = new EditorView({
        parent,
        state: EditorState.create({
            doc: text,
            extensions: [
                EditorView.editable.of(false),
                EditorState.readOnly.of(true),
                EditorState.changeFilter.of(() => false),
                markdownExtensions
            ]
        })
    });

    view.dispatch({
        effects: noteLinks(workspace, entry, { open })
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
                markdownExtensions,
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
                remoteCursors,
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

function separator(text: string): "\r\n" | "\n" {
    return text.includes("\r\n") && !/(?<!\r)\n/u.test(text) ? "\r\n" : "\n";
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
