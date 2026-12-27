import { normalizePath } from "sync-client";
import {
    parser,
    GFM,
    type InlineContext,
    type MarkdownConfig
} from "@lezer/markdown";
import {
    basename,
    decodeNote,
    folderOf,
    isMarkdown,
    mimeFor,
    titleOf
} from "./files";
import type { Entry, Vault } from "./storage";
import { WikiIndex, wikiName } from "./wiki-index";

// Use the same inline parser in the editor and the on-disk link index. Code,
// escaped brackets and ordinary Markdown links keep their normal meaning.
export const wikiSyntax: MarkdownConfig = {
    defineNodes: ["WikiLink", "WikiEmbed"],
    parseInline: [
        {
            name: "WikiLink",
            before: "Link",

            parse(cx: InlineContext, next: number, pos: number): number {
                const embed = next === 33;
                const start = embed ? pos + 1 : pos;

                if (
                    (next !== 91 && !embed) ||
                    cx.char(start + 1) !== 91 ||
                    cx.hasOpenLink
                ) {
                    return -1;
                }

                const match =
                    /^\[\[([^[\]\n|#]+)(?:#[^[\]\n|]*)?(?:\|[^[\]\n]*)?\]\]/u.exec(
                        cx.slice(start, cx.end)
                    );

                return match?.[1] !== undefined && match[1].trim().length > 0
                    ? cx.addElement(
                          cx.elt(
                              embed ? "WikiEmbed" : "WikiLink",
                              pos,
                              start + match[0].length
                          )
                      )
                    : -1;
            }
        }
    ]
};

const markdown = parser.configure([GFM, wikiSyntax]);

export function wikiParts(raw: string): { href: string; label: string } {
    const [title = "", alias = ""] = raw
        .slice(raw.startsWith("!") ? 3 : 2, -2)
        .split("|", 2);

    const [href = ""] = title.split("#", 1);

    return {
        href: href.trim(),
        label: alias.trim() || title.trim()
    };
}

export function attachmentLink(note: string, target: string): string {
    const label = titleOf(target).replace(/[\\[\]]/gu, "\\$&");
    const prefix = mimeFor(target).startsWith("image/") ? "!" : "";

    return prefix + "[" + label + "](<" + relativeHref(note, target) + ">)";
}

export function resolveHref(note: string, href: string): string | undefined {
    const parts = folderOf(note).split("/").filter(Boolean);

    try {
        for (const part of href.split("/")) {
            if (part === "..") {
                if (!parts.length) {
                    return;
                }

                parts.pop();
            } else if (part && part !== ".") {
                parts.push(
                    decodeURIComponent(part.replace(/\\([\p{P}\p{S}])/gu, "$1"))
                );
            }
        }
    } catch {
        return;
    }

    return normalizePath(parts.join("/"));
}

export function linkedPaths(
    text: string,
    note: string,
    tree?: ReturnType<typeof markdown.parse>,
    wiki?: WikiIndex
): Set<string> {
    const paths = new Set<string>();

    for (const link of destinations(text, note, tree)) {
        const path = linkTarget(link, note, wiki);

        if (link.unused !== true && path !== undefined && path !== "") {
            paths.add(path);
        }
    }

    return paths;
}

// The vault invalidates a source on edit, move or deletion. Cache parsed
// references only and resolve wiki names against the current file listing.
export class LinkIndex {
    private readonly refs = new Map<string, LinkDestination[]>();
    private readonly sources = new Map<string, Set<string>>();

    public constructor(private readonly vault: Vault) {}

    public forget(path: string): void {
        for (const link of this.refs.get(path) ?? []) {
            const key = targetKey(link);
            const sources = this.sources.get(key);
            sources?.delete(path);

            if (sources?.size === 0) {
                this.sources.delete(key);
            }
        }

        this.refs.delete(path);
    }

    public async find(
        target: Entry,
        files: Entry[],
        wiki: WikiIndex,
        signal: AbortSignal
    ): Promise<Entry[]> {
        const result: Entry[] = [];

        for (const file of files) {
            signal.throwIfAborted();

            if (file.id === target.id || !isMarkdown(file.path)) {
                continue;
            }

            let links = this.refs.get(file.path);

            if (!links) {
                const text = await this.vault.readText(file.id, file.revision);
                signal.throwIfAborted();

                // A queued move or edit can invalidate this lookup before it finishes.
                const current = this.vault.entry(file.id);
                if (
                    current?.revision !== file.revision ||
                    current.path !== file.path
                ) {
                    continue;
                }

                links = this.remember(file.path, text);
            }

            if (
                links.some(
                    (link) =>
                        link.unused !== true &&
                        linkTarget(link, file.path, wiki) === target.path
                )
            ) {
                result.push(file);
            }
        }

        return result;
    }

    public async plan(
        entries: ReadonlyMap<string, Entry>,
        moves: ReadonlyMap<string, string>,
        read: (entry: Entry) => Promise<Blob>,
        remember?: (before: Blob, after: Entry) => void
    ): Promise<{ entry: Entry; blob: Blob }[]> {
        const candidates = new Set<string>();

        for (const [from, to] of moves) {
            if (folderOf(from) !== folderOf(to)) {
                candidates.add(from);
            }

            // A basename can become ambiguous even when some other file moves.
            for (const key of [from, wikiKey(from), wikiKey(to)]) {
                for (const source of this.sources.get(key) ?? []) {
                    candidates.add(source);
                }
            }
        }

        const wiki = new WikiIndex(entries.keys());
        const nextWiki = new WikiIndex(
            Array.from(entries.keys(), (path) => moves.get(path) ?? path)
        );
        const updates = [];

        for (const [path, note] of entries) {
            if (
                !isMarkdown(path) ||
                (this.refs.has(path) && !candidates.has(path))
            ) {
                continue;
            }

            const original = await read(note);
            const text = decodeNote(
                new Uint8Array(await original.arrayBuffer())
            );

            const links = this.remember(path, text);
            if (text === undefined) {
                continue;
            }

            const next = linksAfterMove(
                text,
                path,
                moves,
                links,
                wiki,
                nextWiki
            );

            if (next !== text) {
                const blob = new Blob([next]);

                const entry = {
                    ...note,
                    path: moves.get(path) ?? path,
                    revision: crypto.randomUUID(),
                    modified: Date.now(),
                    size: blob.size
                };

                updates.push({ entry, blob });
                remember?.(original, entry);
            }
        }

        return updates;
    }

    private remember(
        path: string,
        text: string | undefined
    ): LinkDestination[] {
        const cached = this.refs.get(path);
        if (cached) {
            return cached;
        }

        const links = text === undefined ? [] : destinations(text, path);
        this.refs.set(path, links);

        for (const link of links) {
            const key = targetKey(link);
            const sources = this.sources.get(key) ?? new Set<string>();
            sources.add(path);
            this.sources.set(key, sources);
        }

        return links;
    }
}

function wikiKey(path: string): string {
    return "wiki:" + basename(wikiName(path)).toLowerCase();
}

function relativeHref(note: string, target: string): string {
    const base = folderOf(note).split("/").filter(Boolean);
    const parts = target.split("/");

    while (base.length && base[0] === parts[0]) {
        base.shift();
        parts.shift();
    }

    return [...base.map(() => ".."), ...parts.map(encodeURIComponent)].join(
        "/"
    );
}

interface LinkDestination {
    from: number;
    to: number;
    target: string;
    href: string;
    suffix: string;
    definition?: string;
    unused?: boolean;
    wiki?: { from: number; to: number };
}

function destinations(
    text: string,
    note: string,
    tree = markdown.parse(text)
): LinkDestination[] {
    const links: LinkDestination[] = [];
    const references = new Set<string>();
    const definitions = new Map<string, number>();

    const label = (from: number, to: number): string =>
        text.slice(from, to).trim().replace(/\s+/gu, " ").toUpperCase();

    tree.iterate({
        enter(node) {
            if (node.name === "FencedCode" || node.name === "CodeBlock") {
                return false;
            }

            if (node.name === "WikiLink" || node.name === "WikiEmbed") {
                const raw = text.slice(node.from, node.to);
                const { href } = wikiParts(raw);
                const from = node.from + raw.indexOf(href, 2);

                links.push({
                    from,
                    to: from + href.length,
                    href,
                    suffix: "",
                    wiki: { from: node.from, to: node.to },
                    target: ""
                });

                return;
            }

            if (node.name === "Link" || node.name === "Image") {
                const marks = node.node.getChildren("LinkMark");

                if (marks.length === 2 && marks[0] && marks[1]) {
                    const explicit = node.node.getChild("LinkLabel");

                    references.add(
                        explicit && explicit.to - explicit.from > 2
                            ? label(explicit.from + 1, explicit.to - 1)
                            : label(marks[0].to, marks[1].from)
                    );
                }
            }

            if (node.name !== "URL") {
                return;
            }

            const { parent } = node.node;

            if (
                !parent ||
                !["Link", "Image", "LinkReference"].includes(parent.name)
            ) {
                return;
            }

            let definition: string | undefined = undefined;

            if (parent.name === "LinkReference") {
                const key = parent.getChild("LinkLabel");
                if (!key) {
                    return;
                }

                definition = label(key.from + 1, key.to - 1);

                if (!definitions.has(definition)) {
                    definitions.set(definition, node.from);
                }
            }

            const raw = text.slice(node.from, node.to).replace(/^<|>$/gu, "");
            if (!raw || /^(?:[a-z][a-z\d+.-]*:|\/|#|\?)/iu.test(raw)) {
                return;
            }

            const at = raw.search(/[?#]/u);
            const href = at < 0 ? raw : raw.slice(0, at);
            const target = resolveHref(note, href);

            if (target === undefined) {
                return;
            }

            links.push({
                from: node.from,
                to: node.to,
                target,
                href,
                ...(definition !== undefined && { definition }),
                suffix: at < 0 ? "" : raw.slice(at)
            });

            return true;
        }
    });

    // Moves also rewrite unused and duplicate definitions. Only the first
    // definition of a referenced label contributes to backlinks.
    for (const link of links) {
        if (link.definition !== undefined) {
            link.unused =
                !references.has(link.definition) ||
                definitions.get(link.definition) !== link.from;
        }
    }

    return links;
}

function linkTarget(
    link: LinkDestination,
    note: string,
    wiki?: WikiIndex
): string | undefined {
    return link.wiki ? wiki?.resolve(note, link.href) : link.target;
}

function targetKey(link: LinkDestination): string {
    return link.wiki ? wikiKey(link.href) : link.target;
}

function linksAfterMove(
    text: string,
    note: string,
    moves: ReadonlyMap<string, string>,
    links: LinkDestination[],
    wiki: WikiIndex,
    nextWiki: WikiIndex
): string {
    const nextNote = moves.get(note) ?? note;
    let end = 0;
    const chunks: string[] = [];

    for (const link of links) {
        const before = linkTarget(link, note, wiki);
        if (before === undefined) {
            continue;
        }

        const target = moves.get(before) ?? before;

        if (link.wiki) {
            if (nextWiki.resolve(nextNote, link.href) === target) {
                continue;
            }

            let name = isMarkdown(link.href) ? target : wikiName(target);

            if (
                !link.href.includes("/") &&
                nextWiki.resolve(nextNote, basename(name)) === target
            ) {
                name = basename(name);
            }

            if (nextWiki.resolve(nextNote, name) !== target) {
                name = "/" + target;
            }

            // Wiki syntax has no escape for delimiters in a filename. Use
            // a normal Markdown destination and preserve the alias and heading.
            if (/[[\]#|]/u.test(name) || name.trim() !== name) {
                const { from, to } = link.wiki;
                chunks.push(
                    text.slice(end, from),
                    markdownForWiki(text.slice(from, to), nextNote, target)
                );
                end = to;
                continue;
            }

            chunks.push(text.slice(end, link.from), name);
            end = link.to;
            continue;
        }

        if (target === before && folderOf(note) === folderOf(nextNote)) {
            continue;
        }

        // Preserve the original spelling when it still resolves from the new location.
        if (resolveHref(nextNote, link.href) === target) {
            continue;
        }

        const href = relativeHref(nextNote, target);
        chunks.push(text.slice(end, link.from), "<" + href + link.suffix + ">");
        end = link.to;
    }

    return chunks.length ? chunks.join("") + text.slice(end) : text;
}

function markdownForWiki(raw: string, note: string, target: string): string {
    const label = wikiParts(raw).label.replace(/[\\[\]]/gu, "\\$&");
    const [title = ""] = raw.slice(0, -2).split("|", 1);
    const hash = title.indexOf("#");
    const fragment =
        hash < 0 ? "" : "#" + encodeURIComponent(title.slice(hash + 1));
    const prefix = raw.startsWith("!") ? "!" : "";

    return `${prefix}[${label}](<${relativeHref(note, target)}${fragment}>)`;
}
