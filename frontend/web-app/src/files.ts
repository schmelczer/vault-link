import { createIgnoreMatcher, pathsConflict } from "sync-client";

export const encoder = new TextEncoder();
export const decoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true
});
const ignored = createIgnoreMatcher([]);

export function decodeNote(bytes: Uint8Array) {
    if (bytes.includes(0)) return undefined;
    try {
        return decoder.decode(bytes);
    } catch {
        return undefined;
    }
}

export const isNote = (path: string) => /\.(md|markdown|txt)$/iu.test(path);
export const basename = (path: string) => path.split("/").at(-1) ?? path;
export const titleOf = (path: string) =>
    isNote(path) ? basename(path).replace(/\.[^.]+$/u, "") : basename(path);
export const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export function formatBytes(size: number) {
    const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
        size /= 1024;
        unit++;
    }
    return `${+size.toFixed(1)} ${units[unit]}`;
}

export function validatePath(path: string, otherPaths: Iterable<string>): void {
    if (!path.isWellFormed() || path !== path.normalize("NFC") || ignored(path)) {
        throw new Error("Choose a different filename. This path is reserved or invalid.");
    }
    for (const part of path.split("/")) {
        if (
            !part ||
            /[<>:"\\|?*\p{Cc}]|[. ]$/u.test(part) ||
            /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu.test(part) ||
            encoder.encode(part).length > 255
        ) {
            throw new Error("Use a portable filename with up to 255 bytes per folder or filename.");
        }
    }
    for (const other of otherPaths) {
        if (pathsConflict(path, other))
            throw new Error(`The path conflicts with “${other}”. Choose another name.`);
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
    return Object.hasOwn(types, extension) ? types[extension] : "application/octet-stream";
}
