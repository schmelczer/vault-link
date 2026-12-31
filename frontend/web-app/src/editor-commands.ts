import type {
    CompletionResult,
    CompletionContext
} from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import { emptyTable } from "./table-tools";

const commands = [
    { label: "Heading", detail: "#", apply: "# " },
    { label: "Subheading", detail: "##", apply: "## " },
    { label: "Task", detail: "- [ ]", apply: "- [ ] " },
    { label: "Bullet list", detail: "–", apply: "- " },
    { label: "Numbered list", detail: "1.", apply: "1. " },
    { label: "Table", detail: "2 × 2", apply: emptyTable + "\n\n" },
    { label: "Quote", detail: ">", apply: "> " }
];

export type Format = "bold" | "italic" | "heading" | "task" | "bullet";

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

export function slash(context: CompletionContext): CompletionResult | null {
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
