import { normalizePath } from "sync-client";
import { parser, GFM } from "@lezer/markdown";
import { decodeNote, folderOf, isMarkdown, mimeFor, titleOf } from "./files";
import type { Entry } from "./storage";

const markdown = parser.configure(GFM);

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

function resolveHref(note: string, href: string): string | undefined {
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
}
function destinations(
    text: string,
    note: string,
    tree = markdown.parse(text),
    referencedOnly = false
): LinkDestination[] {
    const links: LinkDestination[] = [];
    const references = new Set<string>();
    const definitions = new Set<string>();
    const label = (from: number, to: number): string =>
        text.slice(from, to).trim().replace(/\s+/gu, " ").toUpperCase();
    tree.iterate({
        enter(node) {
            if (
                referencedOnly &&
                (node.name === "Link" || node.name === "Image")
            ) {
                const marks = node.node.getChildren("LinkMark");
                if (marks.length === 2) {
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
                definition,
                suffix: at < 0 ? "" : raw.slice(at)
            });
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
    tree?: ReturnType<typeof markdown.parse>
): Set<string> {
    return new Set(
        destinations(text, note, tree, true).map((link) => link.target)
    );
}

export function linksAfterMove(
    text: string,
    note: string,
    moves: ReadonlyMap<string, string>,
    links = destinations(text, note)
): string {
    const nextNote = moves.get(note) ?? note;
    let end = 0;
    const chunks: string[] = [];
    for (const link of links) {
        const target = moves.get(link.target) ?? link.target;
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
        read: (entry: Entry) => Promise<Blob>
    ): Promise<{ entry: Entry; blob: Blob }[]> {
        const candidates = new Set<string>();
        for (const [from, to] of moves) {
            if (folderOf(from) !== folderOf(to)) {
                candidates.add(from);
            }
            for (const source of this.sources.get(from) ?? []) {
                candidates.add(source);
            }
        }

        const updates = [];
        for (const [path, note] of entries) {
            if (
                !isMarkdown(path) ||
                (this.targets.has(path) && !candidates.has(path))
            ) {
                continue;
            }
            const text = decodeNote(
                new Uint8Array(await (await read(note)).arrayBuffer())
            );
            const links = text === undefined ? [] : destinations(text, path);
            if (!this.targets.has(path)) {
                const targets = new Set(links.map((link) => link.target));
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
            const next = linksAfterMove(text, path, moves, links);
            if (next !== text) {
                const blob = new Blob([next]);
                updates.push({
                    entry: {
                        ...note,
                        path: moves.get(path) ?? path,
                        revision: crypto.randomUUID(),
                        modified: Date.now(),
                        size: blob.size
                    },
                    blob
                });
            }
        }
        return updates;
    }
}
