import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

export interface Cell {
    content?: SyntaxNode;
    from: number;
    to: number;
    prefix: string;
    suffix: string;
}

// Lezer omits empty cells and GFM allows short rows and optional outer pipes.
export function cells(row: SyntaxNode, columns: number): Cell[] {
    const parts: Cell[] = [];
    let child = row.firstChild;
    const leading = child?.name === "TableDelimiter";

    if (leading) {
        child = child?.nextSibling ?? null;
    }

    while (child && parts.length < columns) {
        const content = child.name === "TableCell" ? child : undefined;
        const { from } = child;
        const to = content?.to ?? from;

        parts.push({
            ...(content && { content }),
            from,
            to,
            prefix: "",
            suffix: ""
        });

        if (content) {
            child = content.nextSibling;
        }

        child = child?.nextSibling ?? null;
    }

    const trailing = row.lastChild?.name === "TableDelimiter";
    const missing = parts.length;

    while (parts.length < columns) {
        parts.push({
            from: row.to,
            to: row.to,
            prefix:
                (trailing ? " " : " | ") + "| ".repeat(parts.length - missing),
            suffix: trailing ? " |" : ""
        });
    }

    return parts;
}

function editableContent(cell: Cell): Cell {
    const single = cell.content?.firstChild;
    if (single?.from !== cell.from || single.to !== cell.to) {
        return cell;
    }

    // Keep a wrapping emphasis, code span or link while editing its visible label.
    if (single.name === "Link") {
        const [open, close] = single.getChildren("LinkMark");
        if (open && close) {
            return { ...cell, from: open.to, to: close.from };
        }
    }

    if (
        ["StrongEmphasis", "Emphasis", "InlineCode", "Strikethrough"].includes(
            single.name
        ) &&
        single.firstChild &&
        single.lastChild
    ) {
        return {
            ...cell,
            from: single.firstChild.to,
            to: single.lastChild.from
        };
    }

    return cell;
}

function edit(
    view: EditorView,
    td: HTMLTableCellElement,
    cell: Cell,
    doc: Text
): void {
    if (td.querySelector("input")) {
        return;
    }

    const { from, to, prefix, suffix } = cell;
    const content = editableContent(cell);
    const before = doc.sliceString(from, content.from);
    const after = doc.sliceString(content.to, to);
    const original = doc.sliceString(from, to);
    let inserted = original;

    const input = document.createElement("input");

    input.setAttribute("aria-label", "Edit table cell");
    input.value = doc
        .sliceString(content.from, content.to)
        .replaceAll("\\|", "|");

    const replace = (value: string): void => {
        const end = from + inserted.length;

        // A remote update can replace the table during a cell edit.
        if (view.state.doc.sliceString(from, end) !== inserted) {
            input.blur();
            return;
        }

        if (value === inserted) {
            return;
        }

        inserted = value;
        view.dispatch({
            changes: { from, to: end, insert: value },
            userEvent: "input"
        });
    };

    input.oninput = (): void => {
        // An unescaped pipe would change the column count.
        const text = input.value.replaceAll(
            /(\\*)\|/gu,
            (_, escapes: string) => escapes + (escapes.length % 2 ? "|" : "\\|")
        );

        // When an outer cell is cleared, its separator would become the table's
        // outer pipe. Keep the column (and a valid header) with an explicit edge.
        if (!text.trim() && cell.content) {
            const left = cell.content.prevSibling ? "" : "| ";
            const right = cell.content.nextSibling ? "" : " |";
            replace(left + right);

            return;
        }

        const value = prefix + before + text + after + suffix;
        const touchesPipe = doc.sliceString(to, to + 1) === "|";
        replace(touchesPipe && value.endsWith("\\") ? value + " " : value);
    };

    input.onblur = (): void => {
        input.remove();
        view.requestMeasure();
    };

    input.onkeydown = (event): void => {
        event.stopPropagation();

        if (event.isComposing) {
            return;
        }

        if (event.key === "Escape" || event.key === "Enter") {
            event.preventDefault();

            if (event.key === "Escape") {
                replace(original);
            }

            td.focus();
        } else if (event.key === "Tab") {
            const table = td.closest("table");
            const all = Array.from(
                table?.querySelectorAll<HTMLTableCellElement>("th,td") ?? []
            );
            const index = all.indexOf(td) + (event.shiftKey ? -1 : 1);
            const next = index < 0 ? undefined : all.at(index);

            if (next) {
                event.preventDefault();
                next.scrollIntoView({ block: "nearest", inline: "nearest" });
                next.click();
            }
        }
    };

    td.append(input);
    input.focus({ preventScroll: true });
    input.select();
}

export function bindCell(
    td: HTMLTableCellElement,
    cell: Cell,
    doc: Text,
    view: EditorView
): void {
    td.tabIndex = 0;

    td.onclick = (event): void => {
        if (
            event.target instanceof Element &&
            !event.target.closest("a, input")
        ) {
            edit(view, td, cell, doc);
        }
    };

    td.onkeydown = (event): void => {
        if (event.target === td && ["Enter", " "].includes(event.key)) {
            event.preventDefault();
            edit(view, td, cell, doc);
        }
    };
}
