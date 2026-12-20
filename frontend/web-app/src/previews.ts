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
import { tableTools } from "./table-tools";
import { bindCell, cells } from "./table-cells";
import type { WikiIndex } from "./links";
import { wikiParts, resolveHref } from "./links";
import { mimeFor } from "./files";
import type { Vault, Entry } from "./storage";

interface Links {
    noteId: string;
    resolve: (href: string, wiki: boolean) => string | undefined;
    open: (id: string) => void;
    create?: (href: string) => void;
    ambiguous: (href: string) => boolean;
    enlarge?: (url: string, alt: string) => void;
    choices: (
        imagesOnly: boolean
    ) => { label: string; detail: string; href: string }[];
    image: (id: string) => Promise<Blob | undefined>;
}

export const setLinks = StateEffect.define<Links>();

export function noteLinks(
    vault: Vault,
    note: Pick<Entry, "path" | "id">,
    entries: ReadonlyMap<string, Pick<Entry, "id">>,
    index: WikiIndex,
    actions: Pick<Links, "open" | "create" | "enlarge">
): StateEffect<Links> {
    const { path } = note;

    return setLinks.of({
        ...actions,
        noteId: note.id,

        resolve(href, internal) {
            const target = internal
                ? index.resolve(path, href)
                : resolveHref(path, href);

            return target !== undefined ? entries.get(target)?.id : undefined;
        },

        ambiguous: (href) => index.ambiguous(href),
        choices: (imagesOnly) => index.suggestions(path, imagesOnly),

        async image(id) {
            const entry = vault.entry(id);
            if (!entry || !mimeFor(entry.path).startsWith("image/")) {
                return;
            }

            const snapshot = await vault.snapshot(id);
            if (snapshot) {
                const { blob } = snapshot;
                return blob.slice(0, blob.size, mimeFor(snapshot.entry.path));
            }

            return undefined;
        }
    });
}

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

    public override eq(other: WikiLink): boolean {
        return this.raw === other.raw && this.links === other.links;
    }

    public toDOM(): HTMLElement {
        const { href, label } = wikiParts(this.raw);
        const id = this.links.resolve(href, true);

        if (id === undefined) {
            const ambiguous = this.links.ambiguous(href);
            const canCreate = !ambiguous && this.links.create !== undefined;
            const missing = document.createElement(
                canCreate ? "button" : "span"
            );

            missing.className = "md-missing";
            missing.textContent = label;

            missing.title = ambiguous
                ? "Multiple matches. Include a folder path."
                : canCreate
                  ? "Create note " + href
                  : href;

            if (canCreate) {
                missing.onclick = (): void => {
                    this.links.create?.(href);
                };
            }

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

function reveal(view: EditorView, element: HTMLElement): void {
    if (view.state.readOnly) {
        return;
    }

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

    public override eq(other: WebLink): boolean {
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
    public override eq(): boolean {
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
        private readonly raw: string,
        private readonly id: string | undefined,
        private readonly links: Links
    ) {
        super();
    }

    public override eq(other: InlineImage): boolean {
        return (
            this.href === other.href &&
            this.raw === other.raw &&
            this.id === other.id
        );
    }

    public toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("span");
        const img = document.createElement("img");
        wrap.className = "md-image";
        wrap.title = view.state.readOnly ? this.href : "Edit image Markdown";

        wrap.onclick = (e): void => {
            if (e.target === wrap || e.target === img) {
                reveal(view, wrap);
            }
        };

        const edge = this.raw.startsWith("![[")
            ? this.raw.length - 2
            : this.raw.indexOf("](");
        const size = /\|(\d{1,4})$/u.exec(this.raw.slice(0, edge));
        img.alt = size
            ? this.alt.replace(/\|?\d+$/u, "") || this.href
            : this.alt;

        if (size) {
            img.width = Number(size[1]);
        }

        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";

        const unavailable = (): void => {
            wrap.textContent = this.alt || "Image unavailable";
            wrap.classList.add("md-missing");
        };

        img.onerror = unavailable;
        const zoom = document.createElement("button");
        zoom.className = "image-zoom";
        zoom.title = "View full image";
        zoom.setAttribute("aria-label", zoom.title);
        zoom.textContent = "⤢";

        zoom.onclick = (): void => {
            this.links.enlarge?.(img.src, img.alt);
        };

        const handle = document.createElement("button");
        handle.className = "image-resize";
        handle.setAttribute("aria-label", "Resize image");
        handle.title =
            "Drag or use arrow keys to resize · Double-click to reset";

        const clamp = (next: number): number =>
            Math.min(4096, Math.max(48, Math.round(next)));

        const commit = (width?: number): void => {
            const from = view.posAtDOM(wrap);

            if (
                edge < 0 ||
                view.state.doc.sliceString(from, from + this.raw.length) !==
                    this.raw
            ) {
                return;
            }

            view.dispatch({
                changes: {
                    from: from + (size?.index ?? edge),
                    to: from + edge,
                    insert: width !== undefined ? "|" + width : ""
                },
                userEvent: "input.resize"
            });
        };

        handle.onpointerdown = (e): void => {
            e.preventDefault();
            handle.setPointerCapture(e.pointerId);

            const start = e.clientX;
            const { width } = img.getBoundingClientRect();
            let next: number | undefined = undefined;

            handle.onpointermove = (event): void => {
                next = clamp(width + event.clientX - start);
                img.width = next;
                view.requestMeasure();
            };

            handle.onpointerup = (): void => {
                handle.onpointermove = null;

                if (next !== undefined) {
                    commit(next);
                }
            };

            handle.onpointercancel = (): void => {
                handle.onpointermove = null;

                if (size) {
                    img.width = Number(size[1]);
                } else {
                    img.removeAttribute("width");
                }
            };
        };

        handle.onkeydown = (e): void => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                commit(clamp(img.width + (e.key === "ArrowRight" ? 24 : -24)));
            }
        };

        handle.ondblclick = (): void => {
            commit();
        };

        const placeholder = document.createTextNode(img.alt);
        wrap.append(placeholder);

        img.onload = (): void => {
            if (!wrap.contains(img)) {
                return;
            }

            if (!view.state.readOnly) {
                wrap.append(zoom, handle);
            }

            view.requestMeasure();
        };

        const display = (src: string): void => {
            img.src = src;
            wrap.replaceChildren(img);
        };

        if (this.id !== undefined) {
            void this.links
                .image(this.id)
                .then((blob) => {
                    if (!wrap.contains(placeholder)) {
                        return;
                    }

                    if (!blob) {
                        unavailable();
                        return;
                    }

                    const src = URL.createObjectURL(blob);
                    wrap.dataset.src = src;
                    display(src);
                })
                .catch(unavailable);
        } else {
            display(this.href);
        }

        return wrap;
    }

    public override destroy(dom: HTMLElement): void {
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
            : new InlineImage(href, label, raw, id, links);
    }

    const url = node.name === "URL" ? node : node.getChild("URL");
    if (!url) {
        return;
    }

    const href = doc.sliceString(url.from, url.to).replace(/^<|>$/gu, "");
    const [open, close] = node.getChildren("LinkMark");
    const label = open && close ? doc.sliceString(open.to, close.from) : href;

    if (node.name === "Image") {
        const remote = /^https:\/\//iu.test(href);
        const id = remote
            ? undefined
            : links.resolve(href.replace(/[?#].*$/su, ""), false);

        return remote || id !== undefined
            ? new InlineImage(href, label, raw, id, links)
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
