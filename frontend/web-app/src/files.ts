import {
    createIgnoreMatcher,
    isPortableSegment,
    normalizePath,
    pathsConflict
} from "sync-client";
import { posix } from "path";

export const encoder = new TextEncoder();
export const decoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true
});

const ignored = createIgnoreMatcher([]);

export function decodeNote(bytes: Uint8Array): string | undefined {
    if (bytes.includes(0)) {
        return undefined;
    }

    try {
        return decoder.decode(bytes);
    } catch {
        return undefined;
    }
}

export const isMarkdown = (path: string): boolean =>
    /\.(md|markdown)$/iu.test(path);

export const isBase = (path: string): boolean => /\.base$/iu.test(path);

export const isNote = (path: string): boolean =>
    isMarkdown(path) || /\.txt$/iu.test(path);

export const basename = (path: string): string =>
    path.split("/").at(-1) ?? path;

export const withoutExtension = (path: string): string =>
    path.slice(0, path.length - posix.extname(path).length);

export const titleOf = (path: string): string =>
    basename(withoutExtension(path));

export function pathForTitle(source: string, draft: string): string {
    if (draft === withoutExtension(source)) {
        return source;
    }

    const name = normalizePath(draft.trim());
    if (!basename(name)) {
        throw new Error("Enter a filename.");
    }

    const extension = posix.extname(source);
    if (!extension && posix.extname(name)) {
        throw new Error(
            "This file has no extension. Choose a name without a suffix."
        );
    }

    return name + extension;
}

export const folderOf = (path: string): string =>
    path.slice(0, Math.max(0, path.lastIndexOf("/")));

export const inFolder = (folder: string, name: string): string =>
    folder ? folder + "/" + name : name;

export function pathForSegment(
    source: string,
    draft: string,
    folder?: string
): string {
    if (/[/\\]/u.test(draft)) {
        throw new Error("Enter a single name without slashes.");
    }

    if (folder === undefined) {
        const filename = pathForTitle(basename(source), draft);

        return inFolder(folderOf(source), filename);
    }

    if (!source.startsWith(folder + "/")) {
        throw new Error("The file is no longer in this folder.");
    }

    if (draft === basename(folder)) {
        return source;
    }

    const name = normalizePath(draft.trim());
    if (!name) {
        throw new Error("Enter a folder name.");
    }

    return inFolder(folderOf(folder), name) + source.slice(folder.length);
}

export function folderChain(folder: string): string[] {
    const chain: string[] = [];

    for (let path = folder; path; path = folderOf(path)) {
        chain.push(path);
    }

    return chain.reverse();
}

export function conflictsWithFolder(path: string, folder: string): boolean {
    return !path.startsWith(folder + "/") && pathsConflict(path, folder);
}

export function formatBytes(size: number): string {
    const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
    let unit = 0;

    while (size >= 1024 && unit < units.length - 1) {
        size /= 1024;
        unit++;
    }

    return `${+size.toFixed(1)} ${units[unit]}`;
}

export function validatePath(
    path: string,
    otherPaths: Iterable<string>,
    folders: Iterable<string> = []
): void {
    if (!path.isWellFormed() || path !== normalizePath(path) || ignored(path)) {
        throw new Error(
            "Choose a different filename. This path is reserved or invalid."
        );
    }

    for (const part of path.split("/")) {
        if (!isPortableSegment(part)) {
            throw new Error(
                "Use a portable filename with up to 255 bytes per folder or filename."
            );
        }
    }

    for (const other of otherPaths) {
        if (pathsConflict(path, other)) {
            throw new Error(
                `The path conflicts with “${withoutExtension(other)}”. Choose another name.`
            );
        }
    }

    for (const folder of folders) {
        if (conflictsWithFolder(path, folder)) {
            throw new Error(
                `The path conflicts with folder “${folder}”. Choose another name.`
            );
        }
    }
}

export function mimeFor(path: string): string {
    const types: Record<string, string> = {
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        gif: "image/gif",
        webp: "image/webp",
        avif: "image/avif",
        pdf: "application/pdf"
    };
    const extension = path.split(".").at(-1)?.toLowerCase() ?? "";

    return Object.hasOwn(types, extension)
        ? types[extension]
        : "application/octet-stream";
}

export function downloadFile(path: string, blob: Blob): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = basename(path);
    a.click();

    setTimeout(() => {
        URL.revokeObjectURL(url);
    }, 30000);
}
