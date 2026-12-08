import { FileKind } from "sync-client";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
    closeSync,
    constants,
    copyFileSync,
    fchmodSync,
    fsyncSync,
    lstatSync,
    renameSync,
    openSync,
    readFileSync,
    unlinkSync,
    writeFileSync,
    type BigIntStats
} from "node:fs";
import type {
    FileSystemOperations,
    FileSnapshot,
    TextWithCursors
} from "sync-client";

function hasCode(error: unknown, ...codes: string[]): boolean {
    return (
        error instanceof Error &&
        "code" in error &&
        typeof error.code === "string" &&
        codes.includes(error.code)
    );
}

export const VAULTLINK_DIR = ".vaultlink";

/** Optional synchronous probes for adapter fault testing. Probes never add an
 * event-loop yield between native mutations. */
export interface NativeFileProbes {
    checkpoint?: (label: string) => void;
    write?: typeof writeFileSync;
}

/** Preflights reject unsafe paths and links. This is not a sandbox against a
 * hostile process concurrently replacing ancestor directories. */
export class NodeFileSystemOperations implements FileSystemOperations {
    public constructor(
        private readonly root: string,
        private readonly probes: NativeFileProbes = {}
    ) {}
    public async stat(
        relative: string
    ): ReturnType<FileSystemOperations["stat"]> {
        const info = await this.info(await this.resolve(relative));
        if (!info) return undefined;
        return info.isFile()
            ? {
                  kind: FileKind.File,
                  size: Number(info.size),
                  fingerprint: `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
              }
            : {
                  kind: FileKind.Directory,
                  size: Number(info.size)
              };
    }
    public async read(relative: string): Promise<FileSnapshot | undefined> {
        const absolute = await this.resolve(relative);
        const handle = await fs
            .open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW)
            .catch((error: unknown) => {
                if (hasCode(error, "ENOENT", "ENOTDIR")) return undefined;
                throw error;
            });
        if (!handle) return undefined;
        try {
            const before = await handle.stat({ bigint: true });
            assert(
                before.isFile() && before.nlink === 1n,
                "Not an independent regular file"
            );
            const content = new Uint8Array(await handle.readFile());
            const after = await handle.stat({ bigint: true });
            const atPath = await fs.lstat(absolute, { bigint: true });
            assert(
                before.ino === after.ino &&
                    after.ino === atPath.ino &&
                    before.size === after.size &&
                    before.mtimeNs === after.mtimeNs &&
                    before.ctimeNs === after.ctimeNs,
                "File changed during read"
            );
            return { content };
        } finally {
            await handle.close();
        }
    }
    public async listFilesRecursively(
        root = "",
        skip?: (path: string) => boolean
    ): Promise<string[]> {
        const result: string[] = [];
        for (const name of await fs.readdir(await this.resolve(root))) {
            const relative = root ? `${root}/${name}` : name;
            if (skip?.(relative)) continue;
            const entry = await this.stat(relative);
            assert(entry, `File changed during scan: ${relative}`);
            if (entry.kind === FileKind.Directory) {
                result.push(
                    ...(await this.listFilesRecursively(relative, skip))
                );
            } else result.push(relative);
        }
        return result.sort();
    }
    public async createDirectory(relative: string): Promise<void> {
        await this.resolve(relative);
        let current = this.root;
        for (const component of relative.split("/").filter(Boolean)) {
            const next = path.join(current, component);
            try {
                await fs.mkdir(next);
            } catch (error) {
                if (!hasCode(error, "EEXIST")) throw error;
            }
            assert((await fs.lstat(next)).isDirectory());
            current = next;
        }
    }
    public async write(
        relative: string,
        snapshot: FileSnapshot
    ): Promise<void> {
        const destination = await this.resolve(relative);
        await this.createDirectory(
            path.posix.dirname(relative) === "."
                ? ""
                : path.posix.dirname(relative)
        );
        this.replaceFile(relative, destination, snapshot.content);
    }

    private replaceFile(
        relative: string,
        destination: string,
        content: Uint8Array | string
    ): void {
        const before = lstatSync(destination, {
            bigint: true,
            throwIfNoEntry: false
        });
        if (before) {
            assert(
                before.isFile() && before.nlink === 1n,
                "Not an independent regular file"
            );
            // A writable parent alone must not allow replacing a read-only file.
            closeSync(
                openSync(destination, constants.O_WRONLY | constants.O_NOFOLLOW)
            );
        }
        const temporary = path.join(
            path.dirname(destination),
            `.vaultlink-write-${randomUUID()}.tmp`
        );
        const fd = openSync(temporary, "wx", 0o600);
        try {
            try {
                this.probes.checkpoint?.(`native:staging:${relative}`);
                (this.probes.write ?? writeFileSync)(fd, content);
                if (before) fchmodSync(fd, Number(before.mode & 0o777n));
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            const current = lstatSync(destination, {
                bigint: true,
                throwIfNoEntry: false
            });
            assert(
                before?.ino === current?.ino &&
                    before?.dev === current?.dev &&
                    before?.ctimeNs === current?.ctimeNs,
                "File changed during replacement"
            );
            renameSync(temporary, destination);
        } catch (error) {
            unlinkSync(temporary);
            throw error;
        }
    }
    public async atomicUpdateText(
        relative: string,
        updater: (current: TextWithCursors) => TextWithCursors
    ): Promise<string> {
        const absolute = await this.resolve(relative);
        // Keep the read, updater and write in one turn, without yielding to another update.
        const text = readFileSync(absolute, "utf8");
        const result = updater({ text, cursors: [] });
        if (result.text !== text) {
            this.replaceFile(relative, absolute, result.text);
        }
        return result.text;
    }
    public async rename(from: string, to: string): Promise<void> {
        const snapshot = await this.read(from);
        assert(snapshot, `Missing source: ${from}`);
        // Node's rename overwrites destinations on POSIX. Exclusive copy followed
        // by unlink leaves ordinary discoverable files if interrupted.
        await this.createDirectory(
            path.posix.dirname(to) === "." ? "" : path.posix.dirname(to)
        );
        const source = await this.resolve(from);
        const destination = await this.resolve(to);
        const current = readFileSync(source);
        assert(
            current.equals(Buffer.from(snapshot.content)),
            `Source changed during move: ${from}`
        );
        // Do not yield between the exclusive copy and source unlink.
        copyFileSync(source, destination, constants.COPYFILE_EXCL);
        this.probes.checkpoint?.(`native:copied:${from}->${to}`);
        unlinkSync(source);
        this.probes.checkpoint?.(`native:unlinked:${from}->${to}`);
    }
    public async removeEmptyDirectory(relative: string): Promise<boolean> {
        assert(relative, "Cannot remove root");
        const absolute = await this.resolve(relative);
        try {
            await fs.rmdir(absolute);
            return true;
        } catch (error) {
            if (hasCode(error, "ENOENT")) return true;
            if (hasCode(error, "ENOTEMPTY", "EEXIST", "ENOTDIR")) return false;
            throw error;
        }
    }
    public async deleteFile(relative: string): Promise<void> {
        const absolute = await this.resolve(relative);
        const entry = await this.info(absolute);
        if (!entry) return;
        assert(entry.isFile() && entry.nlink === 1n, "Cannot unlink non-file");
        try {
            this.probes.checkpoint?.(`native:before-unlink:${relative}`);
            unlinkSync(absolute);
        } catch (error) {
            if (!hasCode(error, "ENOENT")) throw error;
        }
    }
    private async resolve(relative: string): Promise<string> {
        assert(
            relative === "" ||
                relative
                    .split("/")
                    .every(
                        (p) =>
                            p !== "" &&
                            p !== "." &&
                            p !== ".." &&
                            !p.includes("\\") &&
                            !p.includes("\0") &&
                            (process.platform !== "win32" || !p.includes(":"))
                    ),
            "Unsafe path"
        );
        assert(
            (await fs.lstat(this.root)).isDirectory(),
            "Vault root must be a directory, not a symlink"
        );
        let current = this.root;
        for (const component of relative.split("/").filter(Boolean)) {
            current = path.join(current, component);
            const entry = await this.info(current);
            if (entry)
                assert(
                    entry.isDirectory() ||
                        (entry.isFile() && entry.nlink === 1n),
                    "Symlink, hardlink or special file"
                );
        }
        return current;
    }
    private async info(absolute: string): Promise<BigIntStats | undefined> {
        try {
            return await fs.lstat(absolute, { bigint: true });
        } catch (error) {
            if (hasCode(error, "ENOENT", "ENOTDIR")) return undefined;
            throw error;
        }
    }
}
