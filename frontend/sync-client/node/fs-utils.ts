import {
    closeSync,
    constants,
    fsyncSync,
    lstatSync,
    openSync,
    type BigIntStats
} from "node:fs";
import { lstat } from "node:fs/promises";

export interface VaultPath {
    relative: string;
    absolute: string;
}

export function entryAtSync(name: string): BigIntStats | undefined {
    return lstatSync(name, { bigint: true, throwIfNoEntry: false });
}

export async function entryAt(name: string): Promise<BigIntStats | undefined> {
    return lstat(name, { bigint: true }).catch(ifMissing);
}

export function ifMissing(error: unknown): undefined {
    if (!hasCode(error, "ENOENT", "ENOTDIR")) {
        throw error;
    }

    return undefined;
}

export function isIndependentFile(entry: BigIntStats): boolean {
    return entry.isFile() && entry.nlink === 1n;
}

export function sameFile(
    a: BigIntStats | undefined,
    b: BigIntStats | undefined
): boolean {
    return a !== undefined && a.dev === b?.dev && a.ino === b.ino;
}

export function sameVersion(
    before: BigIntStats,
    after: BigIntStats | undefined
): boolean {
    return sameFile(before, after) && before.ctimeNs === after?.ctimeNs;
}

export function hasCode(error: unknown, ...codes: string[]): boolean {
    return (
        error instanceof Error &&
        "code" in error &&
        typeof error.code === "string" &&
        codes.includes(error.code)
    );
}

export function flush(name: string, directory = false): void {
    if (directory && process.platform === "win32") {
        return;
    }

    // Windows FlushFileBuffers requires a handle opened for writing.
    const access =
        process.platform === "win32" ? constants.O_WRONLY : constants.O_RDONLY;
    const fd = openSync(
        name,
        access | (directory ? constants.O_DIRECTORY : constants.O_NOFOLLOW)
    );

    try {
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
}

/** Pin the device and inode before opening a long-lived vault or its metadata. */
export function pinPath(
    name: string,
    directory: boolean,
    original = entryAtSync(name)
): () => void {
    const checkType = (entry: BigIntStats): boolean =>
        directory ? entry.isDirectory() : isIndependentFile(entry);

    if (!original || !checkType(original)) {
        throw Error(
            `Unsupported ${directory ? "directory" : "metadata file"}: ${name}`
        );
    }

    return () => {
        const current = entryAtSync(name);
        if (!current || !checkType(current) || !sameFile(original, current)) {
            throw Error(`Vault path was removed or replaced: ${name}`);
        }
    };
}
