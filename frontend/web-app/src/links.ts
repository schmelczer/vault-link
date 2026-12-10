import { parser, GFM } from "@lezer/markdown";
import { folderOf, mimeFor, titleOf } from "./files";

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
    return parts.join("/");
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
    moves: ReadonlyMap<string, string>
): string {
    const nextNote = moves.get(note) ?? note;
    let end = 0;
    const chunks: string[] = [];
    for (const link of destinations(text, note)) {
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
