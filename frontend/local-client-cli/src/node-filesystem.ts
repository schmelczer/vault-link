import { FileKind, LocalChangesDuringReconciliation } from "sync-client";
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
    linkSync,
    lstatSync,
    renameSync,
    openSync,
    readFileSync,
    rmSync,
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

function flushDirectory(directory: string): void {
    // Node cannot open a directory handle for fsync on Windows.
    if (process.platform === "win32") return;
    const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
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
        const dir = await this.resolve(root);
        const names = await fs.readdir(dir);
        const removed = new Set<string>();
        // A crash after exclusive publication can leave the private staging
        // link alongside the visible file. Only that reserved link is removed.
        for (const name of names) {
            if (
                !/^\.vaultlink-write-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/iu.test(
                    name
                )
            )
                continue;
            const staging = path.join(dir, name);
            const entry = lstatSync(staging, {
                bigint: true,
                throwIfNoEntry: false
            });
            if (entry?.isFile() && entry.nlink === 2n) {
                unlinkSync(staging);
                removed.add(name);
            }
        }
        for (const name of names) {
            if (removed.has(name)) continue;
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
                flushDirectory(current);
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

    public async writeIfUnchanged(
        relative: string,
        expected: Uint8Array | undefined,
        snapshot: FileSnapshot
    ): Promise<void> {
        const destination = await this.resolve(relative);
        const parent = path.posix.dirname(relative);
        await this.createDirectory(parent === "." ? "" : parent);
        this.replaceFile(relative, destination, snapshot.content, { expected });
    }

    private replaceFile(
        relative: string,
        destination: string,
        content: Uint8Array | string,
        condition?: { expected: Uint8Array | undefined }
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
        if (
            condition &&
            (before === undefined
                ? condition.expected !== undefined
                : condition.expected === undefined ||
                  !readFileSync(destination).equals(condition.expected))
        ) {
            throw new LocalChangesDuringReconciliation(relative);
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
            if (condition && !before) {
                // Exclusive publication also catches a create after the final stat.
                try {
                    linkSync(temporary, destination);
                } catch (error) {
                    if (hasCode(error, "EEXIST"))
                        throw new LocalChangesDuringReconciliation(relative);
                    if (
                        !hasCode(
                            error,
                            "EPERM",
                            "ENOTSUP",
                            "EOPNOTSUPP",
                            "ENOSYS"
                        )
                    )
                        throw error;
                    copyFileSync(
                        temporary,
                        destination,
                        constants.COPYFILE_EXCL
                    );
                }
                this.probes.checkpoint?.(`native:published:${relative}`);
                rmSync(temporary, { force: true });
            } else renameSync(temporary, destination);
            flushDirectory(path.dirname(destination));
        } catch (error) {
            rmSync(temporary, { force: true });
            throw error;
        }
    }
    public async atomicUpdateText(
        relative: string,
        updater: (current: TextWithCursors) => TextWithCursors
    ): Promise<string> {
        const absolute = await this.resolve(relative);
        // Keep the read, updater and write in one turn, without yielding to another update.
        const expected = readFileSync(absolute);
        const text = expected.toString("utf8");
        this.probes.checkpoint?.(`native:text-read:${relative}`);
        const result = updater({ text, cursors: [] });
        if (result.text !== text) {
            this.replaceFile(relative, absolute, result.text, { expected });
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
    public async recoverableRename(
        from: string,
        to: string,
        ticket: string,
        recovering: boolean
    ): Promise<boolean> {
        assert.match(ticket, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu);
        const source = await this.resolve(from);
        const destination = await this.resolve(to, true);
        const staging = path.join(
            path.dirname(destination),
            `.vaultlink-move-${ticket}.tmp`
        );
        const stat = (name: string) =>
            lstatSync(name, { bigint: true, throwIfNoEntry: false });
        const target = stat(destination);
        if (recovering && !stat(staging)) {
            return (
                stat(source) === undefined &&
                target?.isFile() === true &&
                target.nlink === 1n
            );
        }

        if (!recovering) {
            assert(!target, `Destination already exists: ${to}`);
            copyFileSync(source, staging, constants.COPYFILE_EXCL);
            const fd = openSync(
                staging,
                constants.O_RDONLY | constants.O_NOFOLLOW
            );
            try {
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            this.probes.checkpoint?.(`native:move-staged:${from}->${to}`);
        }
        const staged = stat(staging);
        assert(
            staged &&
                staged.isFile() &&
                (staged.nlink === 1n || staged.nlink === 2n)
        );
        let published =
            target?.isFile() === true &&
            target.dev === staged.dev &&
            target.ino === staged.ino;
        if (!target && (!recovering || !stat(source))) {
            // Publishing an exclusive hard link from the destination directory
            // also works when the source resides on another volume. The private
            // name proves ownership across a process crash.
            try {
                linkSync(staging, destination);
            } catch (error) {
                if (!hasCode(error, "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"))
                    throw error;
                // On media without hard links an interrupted copy has no proof
                // of ownership. A later scan preserves both independent files.
                copyFileSync(staging, destination, constants.COPYFILE_EXCL);
            }
            published = true;
            this.probes.checkpoint?.(`native:copied:${from}->${to}`);
        }
        if (published) {
            // The destination and its contents must survive before the source
            // directory entry can be removed, including across mount points.
            const fd = openSync(
                destination,
                constants.O_RDONLY | constants.O_NOFOLLOW
            );
            try {
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            flushDirectory(path.dirname(destination));
            const current = stat(source);
            if (
                current?.isFile() &&
                current.nlink === 1n &&
                readFileSync(source).equals(readFileSync(destination))
            ) {
                unlinkSync(source);
                flushDirectory(path.dirname(source));
                this.probes.checkpoint?.(`native:unlinked:${from}->${to}`);
            }
        } else if (!stat(source)) {
            // An independent replacement occupies the destination and the
            // original disappeared. Restore the private copy without clobbering either edit.
            const parent = path.posix.dirname(from);
            await this.createDirectory(parent === "." ? "" : parent);
            copyFileSync(staging, source, constants.COPYFILE_EXCL);
            const fd = openSync(
                source,
                constants.O_RDONLY | constants.O_NOFOLLOW
            );
            try {
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            flushDirectory(path.dirname(source));
        }
        unlinkSync(staging);
        flushDirectory(path.dirname(staging));
        return published;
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
        return this.unlinkRegularFile(relative);
    }
    public async deleteIfUnchanged(
        relative: string,
        expected: Uint8Array
    ): Promise<void> {
        return this.unlinkRegularFile(relative, expected);
    }
    private async unlinkRegularFile(
        relative: string,
        expected?: Uint8Array
    ): Promise<void> {
        const absolute = await this.resolve(relative);
        const entry = await this.info(absolute);
        if (!entry) return;
        assert(entry.isFile() && entry.nlink === 1n, "Cannot unlink non-file");
        try {
            this.probes.checkpoint?.(`native:before-unlink:${relative}`);
            if (expected && !readFileSync(absolute).equals(expected)) {
                throw new LocalChangesDuringReconciliation(relative);
            }
            unlinkSync(absolute);
            flushDirectory(path.dirname(absolute));
        } catch (error) {
            if (!hasCode(error, "ENOENT")) throw error;
        }
    }
    private async resolve(
        relative: string,
        allowLinkedLeaf = false
    ): Promise<string> {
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
                        (entry.isFile() &&
                            (entry.nlink === 1n ||
                                (allowLinkedLeaf &&
                                    current ===
                                        path.join(this.root, relative) &&
                                    entry.nlink === 2n))),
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
