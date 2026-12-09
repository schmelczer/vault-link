import { basename, folderOf, mimeFor } from "./files";

export function attachmentLink(notePath: string, filePath: string) {
    const base = folderOf(notePath).split("/").filter(Boolean);
    const target = filePath.split("/");
    while (base.length && base[0] === target[0]) {
        base.shift();
        target.shift();
    }
    const href = [...base.map(() => ".."), ...target.map(encodeURIComponent)].join("/");
    const label = basename(filePath).replace(/[\\\[\]]/gu, "\\$&");
    return (
        (mimeFor(filePath).startsWith("image/") ? "!" : "") +
        `[${label}](<${href.replaceAll(">", "%3E")}>)`
    );
}

export function linkedPaths(text: string, path: string): Set<string> {
    const paths = new Set<string>();
    for (const match of text.matchAll(/\]\((?:<([^>\n]+)>|([^()\s]+))\)/gu)) {
        const raw = match[1] ?? match[2];
        if (/^(?:[a-z][a-z\d+.-]*:|\/|#)/iu.test(raw)) continue;
        try {
            const parts = folderOf(path).split("/").filter(Boolean);
            for (const part of decodeURIComponent(raw).split("/")) {
                if (part === "..") parts.pop();
                else if (part && part !== ".") parts.push(part);
            }
            paths.add(parts.join("/"));
        } catch {
            /* An unfinished Markdown link is normal while typing. */
        }
    }
    return paths;
}
