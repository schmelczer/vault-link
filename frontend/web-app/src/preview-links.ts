import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { WidgetType } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { wikiParts } from "./links";

export interface Links {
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

export function internalLink(links: Links, id: string): HTMLAnchorElement {
    const anchor = document.createElement("a");
    anchor.className = "md-internal";
    anchor.href = "#file=" + id;

    anchor.onclick = (event): void => {
        event.preventDefault();
        links.open(id);
    };

    return anchor;
}

export class WikiLink extends WidgetType {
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

export function webLink(href: string): HTMLAnchorElement | undefined {
    if (!/^(?:https?:\/\/|mailto:)/iu.test(href)) {
        return;
    }

    const a = document.createElement("a");
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";

    return a;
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

export class Rule extends WidgetType {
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

export function linkWidget(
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

function reveal(view: EditorView, element: HTMLElement): void {
    if (view.state.readOnly) {
        return;
    }

    const from = view.posAtDOM(element);
    view.dispatch({ selection: { anchor: from + 1 }, scrollIntoView: true });
    view.focus();
}
