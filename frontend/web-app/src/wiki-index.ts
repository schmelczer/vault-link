import { normalizePath } from "sync-client/host";
import {
    basename,
    folderOf,
    inFolder,
    isMarkdown,
    mimeFor,
    withoutExtension
} from "./files";

export const wikiName = (path: string): string =>
    isMarkdown(path) ? withoutExtension(path) : path;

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
