import type { CursorPosition } from "reconcile-text";

export interface FileSnapshot {
    content: Uint8Array;
    cursors?: CursorPosition[];
}

export interface HashedSnapshot {
    content: Uint8Array;
    hash: string;
}

export const EMPTY_HASH =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decodeText(content: Uint8Array): string {
    return decoder.decode(content);
}

export function isBinary(content: Uint8Array): boolean {
    if (content.includes(0)) {
        return true;
    }

    try {
        decodeText(content);
        return false;
    } catch {
        return true;
    }
}

export function isFileTypeMergeable(
    pathOrFileName: string,
    mergeableExtensions: string[]
): boolean {
    const name = pathOrFileName.split("/").at(-1) ?? "";
    const separator = name.lastIndexOf(".");
    if (separator < 0) {
        return false;
    }

    return mergeableExtensions.includes(
        name.slice(separator + 1).toLowerCase()
    );
}

export async function hash(content: Uint8Array): Promise<string> {
    const digest = await globalThis.crypto.subtle.digest(
        "SHA-256",
        new Uint8Array(content)
    );
    return Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0")
    ).join("");
}

export async function toHashedSnapshot({
    content: source
}: {
    content: Uint8Array;
}): Promise<HashedSnapshot> {
    // Own the bytes so later adapter mutations cannot invalidate the hash.
    const content = new Uint8Array(source);
    return { content, hash: await hash(content) };
}
