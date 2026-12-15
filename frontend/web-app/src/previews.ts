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
    type Range,
    type Text
} from "@codemirror/state";
import {
    Decoration,
    EditorView,
    WidgetType,
    type DecorationSet
} from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { bindCell, cells } from "./table-cells";
import { wikiParts } from "./links";

interface Links {
    resolve: (href: string, wiki: boolean) => string | undefined;
    open: (id: string) => void;
    choices: (
        imagesOnly: boolean
    ) => { label: string; detail: string; href: string }[];
    image: (id: string) => Promise<Blob | undefined>;
}

export const setLinks = StateEffect.define<Links>();
const focus = StateEffect.define<boolean>();

function internalLink(links: Links, id: string): HTMLAnchorElement {
    const anchor = document.createElement("a");
    anchor.className = "md-internal";
    anchor.href = "#file=" + id;
    anchor.onclick = (event): void => {
        event.preventDefault();
        links.open(id);
    };
    return anchor;
}

class WikiLink extends WidgetType {
    public constructor(
        private readonly raw: string,
        private readonly links: Links
    ) {
        super();
    }

    public eq(other: WikiLink): boolean {
        return this.raw === other.raw && this.links === other.links;
    }

    public toDOM(): HTMLElement {
        const { href, label } = wikiParts(this.raw);
        const id = this.links.resolve(href, true);
        if (id === undefined) {
            const missing = document.createElement("span");
            missing.className = "md-missing";
            missing.textContent = this.raw;
            missing.title = "No unique file found for " + href;
            return missing;
        }
        const anchor = internalLink(this.links, id);
        anchor.textContent = label;
        anchor.title = href;
        return anchor;
    }
}

function webLink(href: string): HTMLAnchorElement | undefined {
    if (!/^(?:https?:\/\/|mailto:)/iu.test(href)) {
        return;
    }
    const a = document.createElement("a");
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
}

function tableLink(raw: string, links: Links): HTMLElement {
    const href = raw.replace(/^<|>$/gu, "");
    const external = webLink(href);
    if (external) {
        return external;
    }
    const id = links.resolve(href.split(/[?#]/u, 1)[0], false);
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
        const marks = node.getChildren("LinkMark");
        const url = node.getChild("URL");
        if (url && marks.length >= 2) {
            const anchor = tableLink(doc.sliceString(url.from, url.to), links);
            parent.append(anchor);
            parent = anchor;
            from = marks[0].to;
            to = marks[1].from;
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

function reveal(view: EditorView, element: HTMLElement): void {
    const from = view.posAtDOM(element);
    view.dispatch({ selection: { anchor: from + 1 }, scrollIntoView: true });
    view.focus();
}

class WebLink extends WidgetType {
    public constructor(
        private readonly href: string,
        private readonly label: string
    ) {
        super();
    }
    public eq(other: WebLink): boolean {
        return this.href === other.href && this.label === other.label;
    }
    public toDOM(view: EditorView): HTMLElement {
        const a = webLink(this.href) ?? document.createElement("span");
        a.className = "md-external";
        a.textContent = this.label;
        a.title = this.href + " · Alt-click to edit";
        a.onclick = (event): void => {
            if (event.altKey) {
                event.preventDefault();
                reveal(view, a);
            }
        };
        return a;
    }
}

class Rule extends WidgetType {
    public eq(): boolean {
        return true;
    }
    public toDOM(view: EditorView): HTMLElement {
        const hr = document.createElement("hr");
        hr.className = "md-rule";
        hr.onclick = (): void => {
            reveal(view, hr);
        };
        return hr;
    }
}

class InlineImage extends WidgetType {
    public constructor(
        private readonly href: string,
        private readonly alt: string,
        private readonly id: string | undefined,
        private readonly links: Links
    ) {
        super();
    }

    public eq(other: InlineImage): boolean {
        return (
            this.href === other.href &&
            this.alt === other.alt &&
            this.id === other.id
        );
    }

    public toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("span");
        wrap.className = "md-image";
        wrap.title = "Edit image Markdown";
        wrap.onclick = (): void => {
            reveal(view, wrap);
        };
        const img = document.createElement("img");
        img.alt = this.alt;
        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";
        const unavailable = (): void => {
            wrap.textContent = this.alt || "Image unavailable";
            wrap.classList.add("md-missing");
        };
        img.onerror = unavailable;
        wrap.append(img);
        if (this.id !== undefined) {
            void this.links
                .image(this.id)
                .then((blob) => {
                    if (!wrap.contains(img)) {
                        return;
                    }
                    if (!blob) {
                        unavailable();
                        return;
                    }
                    const src = URL.createObjectURL(blob);
                    wrap.dataset.src = src;
                    img.src = src;
                })
                .catch(unavailable);
        } else {
            img.src = this.href;
        }
        img.onload = (): void => {
            view.requestMeasure();
        };
        return wrap;
    }

    public destroy(dom: HTMLElement): void {
        if (dom.dataset.src !== undefined) {
            URL.revokeObjectURL(dom.dataset.src);
        }
        dom.replaceChildren();
    }
}

function linkWidget(
    node: SyntaxNode,
    doc: Text,
    links: Links
): WidgetType | undefined {
    const raw = doc.sliceString(node.from, node.to);
    if (node.name === "WikiLink") {
        return new WikiLink(raw, links);
    }
    if (node.name === "WikiEmbed") {
        const { href, label } = wikiParts(raw);
        const id = links.resolve(href, true);
        return id === undefined
            ? undefined
            : new InlineImage(href, label, id, links);
    }
    const url = node.name === "URL" ? node : node.getChild("URL");
    if (!url) {
        return;
    }
    const href = doc.sliceString(url.from, url.to).replace(/^<|>$/gu, "");
    const marks = node.getChildren("LinkMark");
    const label =
        marks.length >= 2 ? doc.sliceString(marks[0].to, marks[1].from) : href;
    if (node.name === "Image") {
        const remote = /^https:\/\//iu.test(href);
        const id = remote
            ? undefined
            : links.resolve(href.split(/[?#]/u, 1)[0], false);
        return remote || id !== undefined
            ? new InlineImage(href, label, id, links)
            : undefined;
    }
    return /^(?:https?:\/\/|mailto:)/iu.test(href)
        ? new WebLink(href, label)
        : undefined;
}

class Table extends WidgetType {
    public constructor(
        private readonly node: SyntaxNode,
        private readonly doc: Text,
        private readonly links: Links
    ) {
        super();
    }

    public eq(other: Table): boolean {
        return (
            this.links === other.links &&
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

    public updateDOM(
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
                (header ? table.createTHead() : table.tBodies[0]).insertRow();
            const parts = cells(row, alignment.length);
            for (const [column, part] of parts.entries()) {
                let cell = tr.cells.item(column);
                if (!cell) {
                    cell = document.createElement(header ? "th" : "td");
                    cell.append(document.createElement("span"));
                    tr.append(cell);
                }
                cell.style.textAlign = alignment[column];
                const label = cell.querySelector("span");
                if (label) {
                    label.replaceChildren();
                    if (part.content) {
                        inline(label, part.content, this.doc, this.links);
                    }
                }
                bindCell(cell, part, this.doc, view);
            }
            while (tr.cells.length > parts.length) {
                tr.deleteCell(-1);
            }
        }
        while (table.rows.length > index) {
            table.deleteRow(-1);
        }
    }
}

// Block widgets must come from editor state, before CodeMirror measures the viewport.
function previews(state: EditorState, links: Links): DecorationSet {
    const ranges: Range<Decoration>[] = [];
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
                const widget = new Table(node.node, state.doc, links);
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
        }
    });
    return Decoration.set(ranges);
}

interface PreviewState {
    links?: Links;
    focused: boolean;
    all: DecorationSet;
    visible: DecorationSet;
}

const field = StateField.define<PreviewState>({
    create: () => ({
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
