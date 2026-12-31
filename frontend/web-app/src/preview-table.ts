import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { WidgetType } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { tableTools } from "./table-tools";
import { bindCell, cells } from "./table-cells";
import { internalLink, webLink, WikiLink, type Links } from "./preview-links";

export class Table extends WidgetType {
    public constructor(
        private readonly node: SyntaxNode,
        private readonly doc: Text,
        private readonly links: Links,
        private readonly index: number
    ) {
        super();
    }

    public override eq(other: Table): boolean {
        return (
            this.links === other.links &&
            this.index === other.index &&
            this.node.from === other.node.from &&
            this.node.to === other.node.to &&
            this.doc.sliceString(this.node.from, this.node.to) ===
                other.doc.sliceString(other.node.from, other.node.to)
        );
    }

    public toDOM(view: EditorView): HTMLElement {
        const container = document.createElement("div");
        container.className = "md-table";

        const table = document.createElement("table");
        table.createTHead();
        table.createTBody();
        container.append(table);
        this.render(view, table);

        return container;
    }

    public override updateDOM(
        container: HTMLElement,
        view: EditorView,
        previous: this
    ): boolean {
        if (previous.node.from !== this.node.from) {
            return false;
        }

        const table = container.querySelector("table");
        if (!table) {
            return false;
        }

        // Reuse the cells so focus, selection and horizontal scroll survive live saves.
        this.render(view, table);
        return true;
    }

    private render(view: EditorView, table: HTMLTableElement): void {
        const delimiter = this.node.getChild("TableDelimiter");
        if (!delimiter) {
            return;
        }

        const alignment = this.doc
            .sliceString(delimiter.from, delimiter.to)
            .split("|")
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) =>
                s.endsWith(":")
                    ? s.startsWith(":")
                        ? "center"
                        : "right"
                    : "left"
            );

        let index = 0;

        for (let row = this.node.firstChild; row; row = row.nextSibling) {
            const header = row.name === "TableHeader";
            if (!header && row.name !== "TableRow") {
                continue;
            }

            const tr =
                table.rows.item(index++) ??
                (header
                    ? table.createTHead()
                    : (table.tBodies[0] ?? table.createTBody())
                ).insertRow();
            const parts = cells(row, alignment.length);

            for (const [column, part] of parts.entries()) {
                let cell = tr.cells.item(column);
                if (!cell) {
                    cell = document.createElement(header ? "th" : "td");
                    cell.append(document.createElement("span"));
                    tr.append(cell);
                }

                cell.style.textAlign = alignment[column] ?? "left";
                const label = cell.querySelector("span");

                if (label) {
                    label.replaceChildren();

                    if (part.content) {
                        inline(label, part.content, this.doc, this.links);
                    }
                }

                if (!view.state.readOnly) {
                    bindCell(cell, part, this.doc, view);
                }
            }

            while (tr.cells.length > parts.length) {
                tr.deleteCell(-1);
            }
        }

        while (table.rows.length > index) {
            table.deleteRow(-1);
        }

        if (view.state.readOnly) {
            return;
        }

        tableTools(
            view,
            table,
            this.node,
            alignment,
            "vaultlink-table:" + this.links.noteId + ":" + this.index
        );
    }
}

function tableLink(raw: string, links: Links): HTMLElement {
    const href = raw.replace(/^<|>$/gu, "");
    const external = webLink(href);

    if (external) {
        return external;
    }

    const id = links.resolve(href.replace(/[?#].*$/su, ""), false);

    return id !== undefined
        ? internalLink(links, id)
        : document.createElement("span");
}

// Render only known Markdown nodes. Note text, including any HTML, is always text.
function inline(
    parent: HTMLElement,
    node: SyntaxNode,
    doc: Text,
    links: Links
): void {
    let { from, to } = node;

    if (node.name === "Link" || node.name === "Image") {
        const [open, close] = node.getChildren("LinkMark");
        const url = node.getChild("URL");

        if (url && open && close) {
            const anchor = tableLink(doc.sliceString(url.from, url.to), links);
            parent.append(anchor);
            parent = anchor;
            from = open.to;
            to = close.from;
        }
    }

    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.from < from || child.to > to) {
            continue;
        }

        parent.append(doc.sliceString(from, child.from));
        const raw = doc.sliceString(child.from, child.to);

        switch (child.name) {
            case "EmphasisMark":
            case "StrikethroughMark":
            case "CodeMark":
                break;

            case "WikiLink":
                parent.append(new WikiLink(raw, links).toDOM());
                break;

            case "Escape":
                parent.append(raw.slice(1));
                break;
            case "Link":
            case "Image":
                inline(parent, child, doc, links);
                break;
            case "StrongEmphasis":
            case "Emphasis":
            case "Strikethrough":
            case "InlineCode": {
                const tag = {
                    StrongEmphasis: "strong",
                    Emphasis: "em",
                    Strikethrough: "s",
                    InlineCode: "code"
                }[child.name];
                const span = document.createElement(tag);

                inline(span, child, doc, links);
                parent.append(span);
                break;
            }

            default:
                parent.append(raw);
        }

        from = child.to;
    }

    parent.append(doc.sliceString(from, to));
}
