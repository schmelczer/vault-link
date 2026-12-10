import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { constants, readFileSync, unlinkSync, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
    FileKind,
    LocalChangesDuringReconciliation,
    type FileSnapshot,
    type FileStat,
    type FileSystemOperations,
    type TextWithCursors
} from "sync-client";
import {
    moveFile,
    finishMove,
    readDirectoryAfterRecovery,
    replaceFile,
    type NativeFileProbes,
    type WriteCondition
} from "./file-staging";
import {
    entryAt,
    entryAtSync,
    flush,
    hasCode,
    isIndependentFile,
    pinPath,
    sameVersion,
    type VaultPath
} from "./fs-utils";

export type { NativeFileProbes } from "./file-staging";

export class NodeFileSystemOperations implements FileSystemOperations {
    public readonly verifyRoot: () => void;

    public constructor(
        private readonly root: string,
        private readonly probes: NativeFileProbes = {}
    ) {
        this.verifyRoot = pinPath(root, true);
    }

    public async stat(relative: string): Promise<FileStat | undefined> {
        const { absolute } = await this.resolve(relative);
        const entry = await entryAt(absolute);
        return entry && describe(entry);
    }

    public async read(relative: string): Promise<FileSnapshot | undefined> {
        const { absolute } = await this.resolve(relative);
        const handle = await fs
            .open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW)
            .catch((error: unknown) => {
                if (!hasCode(error, "ENOENT", "ENOTDIR")) {
                    throw error;
                }
            });
        if (!handle) {
            return undefined;
        }

        try {
            const entry = await handle.stat({ bigint: true });
            if (!isIndependentFile(entry)) {
                throw Error(`Unsupported file: ${relative}`);
            }

            return { content: await handle.readFile() };
        } finally {
            await handle.close();
        }
    }

    public async listFilesRecursively(
        root = "",
        skip?: (path: string) => boolean,
        observe?: (path: string, stat?: FileStat) => void
    ): Promise<string[]> {
        await this.resolve(root);
        const files: string[] = [];
        for await (const [relative, entry] of this.walkLeaves(root, skip)) {
            if (isIndependentFile(entry)) {
                files.push(relative);
                observe?.(relative, describe(entry));
            } else {
                if (!observe) {
                    throw unsupportedEntry(relative);
                }

                observe(relative);
                this.probes.unsupported?.(relative);
            }
        }

        this.verifyRoot();
        return files.sort();
    }

    public async createDirectory(relative: string): Promise<void> {
        const parts = validatedParts(relative);
        this.verifyRoot();
        let current = this.root;
        for (const part of parts) {
            const next = path.join(current, part);
            try {
                await fs.mkdir(next);
                flush(current, true);
            } catch (error) {
                if (!hasCode(error, "EEXIST")) {
                    throw error;
                }
            }

            if (!(await fs.lstat(next)).isDirectory()) {
                throw Error(`Expected directory: ${next}`);
            }

            current = next;
        }
    }

    public async removeEmptyDirectory(relative: string): Promise<boolean> {
        assert(relative, "Cannot remove root");
        const { absolute } = await this.resolve(relative);
        try {
            await fs.rmdir(absolute);
            return true;
        } catch (error) {
            if (hasCode(error, "ENOENT")) {
                return true;
            }

            if (hasCode(error, "ENOTEMPTY", "EEXIST", "ENOTDIR")) {
                return false;
            }

            throw error;
        }
    }

    public async write(
        relative: string,
        snapshot: FileSnapshot
    ): Promise<void> {
        return this.writeSnapshot(relative, snapshot);
    }

    public async writeIfUnchanged(
        relative: string,
        expected: Uint8Array | undefined,
        snapshot: FileSnapshot
    ): Promise<void> {
        return this.writeSnapshot(relative, snapshot, { expected });
    }

    public async atomicUpdateText(
        relative: string,
        updater: (current: TextWithCursors) => TextWithCursors
    ): Promise<string> {
        const file = await this.resolve(relative);
        const expected = readFileSync(file.absolute);
        const text = expected.toString("utf8");
        this.probes.checkpoint?.(`native:text-read:${relative}`);
        const result = updater({ text, cursors: [] });
        if (text !== result.text) {
            await replaceFile(file, result.text, this.probes, { expected });
        }

        return result.text;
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

    public async rename(from: string, to: string): Promise<void> {
        const ticket = randomUUID();
        await this.createDirectory(parentOf(to));
        const moved = await this.recoverableRename(from, to, ticket, false);
        await this.finishRename(to, ticket);
        if (!moved) {
            throw new LocalChangesDuringReconciliation(to);
        }
    }

    public async recoverableRename(
        from: string,
        to: string,
        ticket: string,
        recovering: boolean
    ): Promise<boolean> {
        const source = await this.resolve(from, recovering);
        const destination = await this.resolve(to, recovering);
        return moveFile(
            source,
            destination,
            ticket,
            recovering,
            this.verifyRoot,
            this.probes
        );
    }

    public async finishRename(to: string, ticket: string): Promise<void> {
        const { absolute: parent } = await this.resolve(parentOf(to));
        finishMove(parent, ticket);
    }

    private async *walkLeaves(
        root: string,
        skip?: (path: string) => boolean
    ): AsyncGenerator<[string, BigIntStats]> {
        const directories = [root];
        while (directories.length) {
            const parent = directories.pop();
            if (parent === undefined) {
                break;
            }

            const directory = path.join(this.root, parent);
            if (!((await entryAt(directory))?.isDirectory() ?? false)) {
                throw new LocalChangesDuringReconciliation(parent);
            }

            for (const name of await readDirectoryAfterRecovery(directory)) {
                const relative = parent ? `${parent}/${name}` : name;
                if (skip?.(relative) ?? false) {
                    continue;
                }

                validatedParts(relative);
                const entry = await entryAt(path.join(directory, name));
                if (!entry) {
                    throw new LocalChangesDuringReconciliation(relative);
                }

                if (entry.isDirectory()) {
                    directories.push(relative);
                } else {
                    yield [relative, entry];
                }
            }
        }
    }

    private async writeSnapshot(
        relative: string,
        snapshot: FileSnapshot,
        condition?: WriteCondition
    ): Promise<void> {
        await this.createDirectory(parentOf(relative));
        const file = await this.resolve(relative);
        await replaceFile(file, snapshot.content, this.probes, condition);
    }

    private async unlinkRegularFile(
        relative: string,
        expected?: Uint8Array
    ): Promise<void> {
        const { absolute } = await this.resolve(relative);
        const before = entryAtSync(absolute);
        if (!before) {
            return;
        }

        if (!isIndependentFile(before)) {
            throw unsupportedEntry(relative);
        }

        this.probes.checkpoint?.(`native:before-unlink:${relative}`);
        if (expected !== undefined) {
            const live = await this.read(relative);
            if (!live) {
                return;
            }

            if (Buffer.compare(live.content, expected) !== 0) {
                throw new LocalChangesDuringReconciliation(relative);
            }
        }

        const current = entryAtSync(absolute);
        if (!current) {
            return;
        }

        if (!sameVersion(before, current)) {
            throw new LocalChangesDuringReconciliation(relative);
        }

        try {
            unlinkSync(absolute);
        } catch (error) {
            if (hasCode(error, "ENOENT")) {
                return;
            }

            throw error;
        }

        flush(path.dirname(absolute), true);
    }

    private async resolve(
        relative: string,
        allowLinkedLeaf = false
    ): Promise<VaultPath> {
        const parts = validatedParts(relative);
        this.verifyRoot();
        let current = this.root;
        const absolute = path.join(current, relative);
        for (const part of parts) {
            current = path.join(current, part);
            const entry = await entryAt(current);
            if (!entry) {
                break;
            }

            if (entry.isDirectory() || isIndependentFile(entry)) {
                continue;
            }

            if (
                allowLinkedLeaf &&
                current === absolute &&
                entry.isFile() &&
                entry.nlink === 2n
            ) {
                continue;
            }

            throw unsupportedEntry(current);
        }

        return { absolute, relative };
    }
}

function parentOf(relative: string): string {
    const parent = path.posix.dirname(relative);
    return parent === "." ? "" : parent;
}

function validatedParts(relative: string): string[] {
    const parts = relative ? relative.split("/") : [];
    for (const part of parts) {
        if (
            !part ||
            part === "." ||
            part === ".." ||
            /[\\\0]/u.test(part) ||
            (process.platform === "win32" && part.includes(":"))
        ) {
            throw Error(`Unsafe vault path: ${relative}`);
        }
    }

    return parts;
}

function unsupportedEntry(name: string): Error {
    return Error(`Unsupported symlink, hardlink or special file: ${name}`);
}

function describe(entry: BigIntStats): FileStat {
    const size = Number(entry.size);
    if (entry.isDirectory()) {
        return { kind: FileKind.Directory, size };
    }

    return {
        kind: FileKind.File,
        size,
        fingerprint: `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`
    };
}
