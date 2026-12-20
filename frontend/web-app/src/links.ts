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
    inFolder,
    isMarkdown,
    mimeFor,
    titleOf,
    withoutExtension
} from "./files";
import type { Entry } from "./storage";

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

const wikiName = (path: string): string =>
    isMarkdown(path) ? withoutExtension(path) : path;

const wikiKey = (path: string): string =>
    "wiki:" + basename(wikiName(path)).toLowerCase();

export class WikiIndex {
    private readonly paths = new Map<string, string>();
    private readonly names = new Map<string, string | undefined>();

    public constructor(paths: Iterable<string>) {
        for (const path of paths) {
            const key = path.toLowerCase();
            this.paths.set(key, path);

            const leaf = basename(key);
            this.names.set(leaf, this.names.has(leaf) ? undefined : path);
        }
    }

    public suggestions(
        note: string,
        imagesOnly: boolean
    ): { label: string; detail: string; href: string }[] {
        const items = [];

        for (const path of this.paths.values()) {
            if (
                path === note ||
                /[[\]#|]/u.test(path) ||
                (imagesOnly && !mimeFor(path).startsWith("image/"))
            ) {
                continue;
            }

            const name = wikiName(path);
            const label = basename(name);
            const href =
                this.resolve(note, label) === path
                    ? label
                    : this.resolve(note, name) === path
                      ? name
                      : "/" + path;

            items.push({ label, detail: folderOf(path) || "Files", href });
        }

        return items;
    }

    public ambiguous(href: string): boolean {
        const name = normalizePath(href).toLowerCase();

        return (
            !name.includes("/") &&
            [name, name + ".md", name + ".markdown"].some(
                (candidate) =>
                    this.names.has(candidate) &&
                    this.names.get(candidate) === undefined
            )
        );
    }

    public resolve(note: string, href: string): string | undefined {
        const name = normalizePath(href).toLowerCase();
        const candidates = [name, name + ".md", name + ".markdown"];

        for (const candidate of candidates) {
            if (!candidate.includes("/")) {
                const local = this.paths.get(
                    inFolder(folderOf(note).toLowerCase(), candidate)
                );

                if (local !== undefined) {
                    return local;
                }
            }

            const found =
                this.paths.get(candidate.replace(/^\//u, "")) ??
                this.names.get(candidate);

            if (found !== undefined) {
                return found;
            }
        }

        return undefined;
    }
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

interface LinkDestination {
    from: number;
    to: number;
    target: string;
    href: string;
    suffix: string;
    definition?: string;
    wiki?: boolean;
}

function destinations(
    text: string,
    note: string,
    tree = markdown.parse(text),
    referencedOnly = false,
    wiki?: WikiIndex
): LinkDestination[] {
    const links: LinkDestination[] = [];
    const references = new Set<string>();
    const definitions = new Set<string>();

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
                    wiki: true,
                    target: wiki?.resolve(note, href) ?? ""
                });

                return;
            }

            if (
                referencedOnly &&
                (node.name === "Link" || node.name === "Image")
            ) {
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

            if (referencedOnly && parent.name === "LinkReference") {
                const key = parent.getChild("LinkLabel");
                if (!key) {
                    return;
                }

                definition = label(key.from + 1, key.to - 1);

                if (definitions.has(definition)) {
                    return;
                }

                definitions.add(definition);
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

    return referencedOnly
        ? links.filter(
              ({ definition }) =>
                  definition === undefined || references.has(definition)
          )
        : links;
}

export function linkedPaths(
    text: string,
    note: string,
    tree?: ReturnType<typeof markdown.parse>,
    wiki?: WikiIndex
): Set<string> {
    return new Set(
        destinations(text, note, tree, true, wiki)
            .map((link) => link.target)
            .filter(Boolean)
    );
}

// Cache references, never note bodies. Resolve wiki names against the current
// directory listing so a newly created note can acquire backlinks immediately.
export class BacklinkIndex {
    private readonly refs = new Map<
        string,
        { path: string; revision: string; links: LinkDestination[] }
    >();

    public async find(
        target: Entry,
        files: Entry[],
        wiki: WikiIndex,
        read: (id: string, revision: string) => Promise<string | undefined>,
        signal: AbortSignal
    ): Promise<Entry[]> {
        const ids = new Set(files.map((file) => file.id));

        for (const id of this.refs.keys()) {
            if (!ids.has(id)) {
                this.refs.delete(id);
            }
        }

        const result: Entry[] = [];

        for (const file of files) {
            if (signal.aborted) {
                return [];
            }

            if (file.id === target.id || !isMarkdown(file.path)) {
                continue;
            }

            let cached = this.refs.get(file.id);

            if (
                cached?.path !== file.path ||
                cached.revision !== file.revision
            ) {
                const text = await read(file.id, file.revision);
                signal.throwIfAborted();

                if (text === undefined) {
                    continue;
                }

                cached = {
                    path: file.path,
                    revision: file.revision,
                    links: destinations(text, file.path, undefined, true)
                };
                this.refs.set(file.id, cached);
            }

            if (
                cached.links.some(
                    (link) =>
                        (link.wiki === true
                            ? wiki.resolve(file.path, link.href)
                            : link.target) === target.path
                )
            ) {
                result.push(file);
            }
        }

        return result;
    }
}

export function linksAfterMove(
    text: string,
    note: string,
    moves: ReadonlyMap<string, string>,
    links = destinations(text, note),
    nextWiki?: WikiIndex
): string {
    const nextNote = moves.get(note) ?? note;
    let end = 0;
    const chunks: string[] = [];

    for (const link of links) {
        const target = moves.get(link.target) ?? link.target;

        if (link.wiki === true) {
            if (
                !target ||
                !nextWiki ||
                nextWiki.resolve(nextNote, link.href) === target
            ) {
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

            chunks.push(text.slice(end, link.from), name);
            end = link.to;
            continue;
        }

        if (target === link.target && folderOf(note) === folderOf(nextNote)) {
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

// Only keep paths, never note contents. A move needs the notes that point to
// the moved files, plus notes whose own base directory is changing.
export class LinkIndex {
    private readonly targets = new Map<string, Set<string>>();
    private readonly sources = new Map<string, Set<string>>();

    public forget(path: string): void {
        for (const target of this.targets.get(path) ?? []) {
            const sources = this.sources.get(target);
            sources?.delete(path);

            if (sources?.size === 0) {
                this.sources.delete(target);
            }
        }

        this.targets.delete(path);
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
                (this.targets.has(path) && !candidates.has(path))
            ) {
                continue;
            }

            const original = await read(note);
            const text = decodeNote(
                new Uint8Array(await original.arrayBuffer())
            );

            const links =
                text === undefined
                    ? []
                    : destinations(text, path, undefined, false, wiki);

            if (!this.targets.has(path)) {
                const targets = new Set(
                    links.map((link) =>
                        link.wiki === true ? wikiKey(link.href) : link.target
                    )
                );

                this.targets.set(path, targets);

                for (const target of targets) {
                    const sources =
                        this.sources.get(target) ?? new Set<string>();
                    sources.add(path);
                    this.sources.set(target, sources);
                }
            }

            if (text === undefined) {
                continue;
            }

            const next = linksAfterMove(text, path, moves, links, nextWiki);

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
}
