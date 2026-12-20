import { isolateHistory } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { cells } from "./table-cells";

type Alignment = "left" | "center" | "right";

const markers = { left: "---", center: ":---:", right: "---:" };

function encode(value: string): string {
    return value
        .replaceAll("\\", "\\\\")
        .replaceAll("|", "\\|")
        .replaceAll(/\r?\n/gu, " ");
}

// Spreadsheet clipboards use quoted TSV, including escaped quotes inside cells.
function spreadsheet(text: string): string[][] {
    let row: string[] = [];
    const result = [row];
    let value = "",
        quoted = false;
    const source = text.replaceAll(/\r\n?/gu, "\n").replace(/\n$/u, "");

    for (let i = 0; i < source.length; i++) {
        const ch = source[i];

        if (ch === '"' && (quoted || !value)) {
            if (quoted && source[i + 1] === '"') {
                value += '"';
                i++;
            } else {
                quoted = !quoted;
            }
        } else if (!quoted && (ch === "\t" || ch === "\n")) {
            row.push(encode(value));
            value = "";

            if (ch === "\n") {
                row = [];
                result.push(row);
            }
        } else {
            value += ch;
        }
    }

    row.push(encode(value));
    return result;
}

function markdown(rows: string[][], align: Alignment[]): string {
    const line = (values: string[]): string =>
        "| " + align.map((_, i) => values[i] ?? "").join(" | ") + " |";

    return [
        line(rows[0] ?? []),
        line(align.map((a) => markers[a])),
        ...rows.slice(1).map(line)
    ].join("\n");
}

export const emptyTable = markdown(
    [
        ["Column 1", "Column 2"],
        ["", ""]
    ],
    ["left", "left"]
);

export function sheetAsTable(text: string): string | undefined {
    if (!text.includes("\t") || !text.trim().includes("\n")) {
        return;
    }

    const rows = spreadsheet(text);
    const [header] = rows;

    if (
        rows.length < 2 ||
        !header ||
        header.length < 2 ||
        rows.some((row) => row.length !== header.length)
    ) {
        return;
    }

    return markdown(
        rows,
        header.map(() => "left")
    );
}

// Remove by position. Adjacent rows or alignments can have identical values.
function removeAt(values: unknown[], index: number): void {
    if (index >= 0 && index < values.length) {
        values.splice(index, 1);
    }
}

function sizeColumns(table: HTMLTableElement, widths: number[]): void {
    table.style.tableLayout = widths.length ? "fixed" : "";
    table.style.width = widths.length
        ? widths.reduce((a, b) => a + b, 0) + "px"
        : "";

    for (const cell of Array.from(table.rows.item(0)?.cells ?? [])) {
        cell.style.width = widths.length ? widths[cell.cellIndex] + "px" : "";
    }
}

function readWidths(key: string, count: number): number[] {
    try {
        const widths: unknown = JSON.parse(localStorage.getItem(key) ?? "null");

        if (
            Array.isArray(widths) &&
            widths.length === count &&
            widths.every((w) => typeof w === "number" && w >= 72 && w <= 1600)
        ) {
            return widths.map(Number);
        }
    } catch {
        /* Optional local layout preference. */
    }

    return [];
}

function saveWidths(key: string, widths: number[]): void {
    try {
        localStorage.setItem(key, JSON.stringify(widths));
    } catch {
        /* Keep this layout for this view. */
    }
}

function resizeColumns(
    table: HTMLTableElement,
    key: string,
    widths: number[]
): void {
    const headers = Array.from(table.rows.item(0)?.cells ?? []);
    sizeColumns(table, widths);

    headers.forEach((cell, index) => {
        const handle =
            cell.querySelector<HTMLButtonElement>(".md-col-resize") ??
            document.createElement("button");
        handle.className = "md-col-resize";
        handle.title = "Drag to resize · Double-click to reset widths";
        handle.setAttribute("aria-label", "Resize column " + (index + 1));

        handle.onclick = (e): void => {
            e.stopPropagation();
        };

        const adjust = (delta: number): void => {
            if (!widths.length) {
                widths.push(
                    ...headers.map((h) =>
                        Math.round(h.getBoundingClientRect().width)
                    )
                );
            }

            widths[index] = Math.min(
                1600,
                Math.max(
                    72,
                    (widths[index] ?? cell.getBoundingClientRect().width) +
                        delta
                )
            );
            sizeColumns(table, widths);
        };

        handle.onpointerdown = (e): void => {
            e.preventDefault();
            e.stopPropagation();
            handle.setPointerCapture(e.pointerId);

            let last = e.clientX;

            handle.onpointermove = (event): void => {
                adjust(event.clientX - last);
                last = event.clientX;
            };
        };

        handle.onlostpointercapture = (): void => {
            handle.onpointermove = null;
            saveWidths(key, widths);
        };

        handle.onkeydown = (e): void => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") {
                return;
            }

            e.preventDefault();
            adjust(e.key === "ArrowLeft" ? -16 : 16);
            saveWidths(key, widths);
        };

        handle.ondblclick = (): void => {
            widths.length = 0;
            sizeColumns(table, widths);
            saveWidths(key, widths);
        };

        if (!handle.parentElement) {
            cell.append(handle);
        }
    });
}

const handlers = new WeakMap<HTMLTableElement, AbortController>();

export function tableTools(
    view: EditorView,
    table: HTMLTableElement,
    node: SyntaxNode,
    align: Alignment[],
    key: string
): void {
    const { doc } = view.state;
    const widths = readWidths(key, align.length);
    resizeColumns(table, key, widths);

    let row = Math.min(Number(table.dataset.row ?? 1), table.rows.length - 1);
    let col = Math.min(Number(table.dataset.col ?? 0), align.length - 1);
    const bar =
        table.parentElement?.querySelector(".md-table-tools") ??
        document.createElement("div");

    bar.className = "md-table-tools";
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "Table controls");

    if (!bar.parentElement) {
        table.before(bar);
    }

    const controls: HTMLButtonElement[] = [];

    const apply = (change: (rows: string[][]) => void): void => {
        if (
            view.state.doc.sliceString(node.from, node.to) !==
            doc.sliceString(node.from, node.to)
        ) {
            return;
        }

        const rows: string[][] = [];

        for (let child = node.firstChild; child; child = child.nextSibling) {
            if (child.name === "TableHeader" || child.name === "TableRow") {
                rows.push(
                    cells(child, align.length).map((c) =>
                        doc.sliceString(c.from, c.to)
                    )
                );
            }
        }

        change(rows);
        const text = markdown(rows, align);
        saveWidths(key, widths);
        table.dataset.row = String(row);
        table.dataset.col = String(col);

        view.dispatch({
            changes: {
                from: node.from,
                to: node.to,
                insert: view.state.toText(
                    text.replaceAll("\n", view.state.lineBreak)
                )
            },
            selection: { anchor: node.from + text.length },
            annotations: isolateHistory.of("full"),
            userEvent: "input.table"
        });
        table.rows.item(row)?.cells.item(col)?.focus({ preventScroll: true });
    };

    const button = (
        label: string,
        caption: string,
        action: () => void
    ): HTMLButtonElement => {
        const control = document.createElement("button");
        control.setAttribute("aria-label", label);
        control.title = label;
        control.textContent = caption;
        control.onclick = action;
        controls.push(control);

        return control;
    };

    button("Add row below", "+ Row", () => {
        apply((rows) => {
            rows.splice(++row, 0, []);
        });
    });

    const delRow = button("Remove row", "− Row", () => {
        apply((rows) => {
            removeAt(rows, row);
            row = Math.min(row, rows.length - 1);
        });
    });

    button("Add column to the right", "+ Column", () => {
        apply((rows) => {
            col++;
            align.splice(col, 0, "left");

            if (widths.length) {
                widths.splice(col, 0, 144);
            }

            for (const line of rows) {
                line.splice(col, 0, "");
            }
        });
    });

    const delCol = button("Remove column", "− Column", () => {
        apply((rows) => {
            removeAt(align, col);
            removeAt(widths, col);

            for (const line of rows) {
                removeAt(line, col);
            }

            col = Math.min(col, align.length - 1);
        });
    });

    const choices: Alignment[] = ["left", "center", "right"];

    const buttons = choices.map((a) => {
        const control = button("Align column " + a, "", () => {
            apply(() => {
                align[col] = a;
            });
        });

        control.className = "md-align";
        control.style.alignItems =
            a === "left" ? "flex-start" : a === "right" ? "flex-end" : "center";

        control.append(
            document.createElement("i"),
            document.createElement("i"),
            document.createElement("i")
        );

        return control;
    });

    const alignment = document.createElement("div");
    alignment.className = "md-align-group";
    alignment.append(...buttons);
    bar.replaceChildren(...controls.slice(0, 4), alignment);

    const refresh = (): void => {
        table.dataset.row = String(row);
        table.dataset.col = String(col);
        delRow.disabled = row === 0;
        delCol.disabled = align.length <= 1;

        buttons.forEach((control, i) => {
            control.setAttribute(
                "aria-pressed",
                String(align[col] === choices[i])
            );
        });
    };

    refresh();
    handlers.get(table)?.abort();

    const listener = new AbortController();
    handlers.set(table, listener);

    table.addEventListener(
        "focusin",
        (e) => {
            const cell =
                e.target instanceof Element && e.target.closest("td,th");

            if (
                cell instanceof HTMLTableCellElement &&
                cell.parentElement instanceof HTMLTableRowElement
            ) {
                row = cell.parentElement.rowIndex;
                col = cell.cellIndex;
                refresh();
            }
        },
        { signal: listener.signal }
    );

    table.onpaste = (e): void => {
        const text = e.clipboardData?.getData("text/plain");

        if (
            text === undefined ||
            !/[\t\n]/u.test(text.replace(/\r?\n$/u, ""))
        ) {
            return;
        }

        e.preventDefault();
        e.stopPropagation();

        if (e.target instanceof HTMLInputElement) {
            e.target.blur();
        }

        apply((rows) => {
            spreadsheet(text).forEach((line, index) => {
                while (align.length < col + line.length) {
                    align.push("left");

                    if (widths.length) {
                        widths.push(144);
                    }
                }

                const target = (rows[row + index] ??= []);

                line.forEach((value, i) => {
                    target[col + i] = value;
                });
            });
        });
    };
}
