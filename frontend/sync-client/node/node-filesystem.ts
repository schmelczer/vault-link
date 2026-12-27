import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { constants, rmSync, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
    FileKind,
    LocalChangesDuringReconciliation,
    type FileListing,
    type FileListOptions,
    type FileSnapshot,
    type FileStat,
    type FolderChanges,
    type RecordPublication,
    type TextWithCursors
} from "sync-client";
import {
    hashFile,
    identity,
    moveFile,
    finishMove,
    readDirectoryAfterRecovery,
    recoverStagedLink,
    replaceFile,
    type NativeFileProbes,
    type WriteCondition
} from "./file-staging";
import {
    entryAt,
    entryAtSync,
    flush,
    hasCode,
    ifMissing,
    isIndependentFile,
    pinPath,
    sameVersion,
    type VaultPath
} from "./fs-utils";

export type { NativeFileProbes } from "./file-staging";

export class NodeFileSystemOperations {
    public readonly verifyRoot: () => void;

    public constructor(
        protected readonly root: string,
        protected readonly probes: NativeFileProbes = {}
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

        await using handle = await fs
            .open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW)
            .catch(ifMissing);

        if (!handle) {
            return undefined;
        }

        const entry = await handle.stat({ bigint: true });
        if (!isIndependentFile(entry)) {
            throw Error(`Unsupported file: ${relative}`);
        }

        return { content: await handle.readFile() };
    }

    public async listFilesRecursively({
        root = "",
        skip,
        unsupported = "throw"
    }: FileListOptions = {}): Promise<FileListing> {
        await this.resolve(root);

        const files: FileListing["files"] = [];
        const blocked: string[] = [];
        const directories = [root];

        for (;;) {
            const parent = directories.pop();
            if (parent === undefined) {
                break;
            }

            const directory = path.join(this.root, parent);
            if ((await entryAt(directory))?.isDirectory() !== true) {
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
                } else if (isIndependentFile(entry)) {
                    files.push({ path: relative, stat: describe(entry) });
                } else if (unsupported === "report") {
                    blocked.push(relative);
                    this.probes.unsupported?.(relative);
                } else {
                    throw unsupportedEntry(relative);
                }
            }
        }

        this.verifyRoot();
        files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

        return { files, blocked };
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
        snapshot: FileSnapshot,
        condition?: WriteCondition
    ): Promise<void> {
        await this.createDirectory(parentOf(relative));

        const file = await this.resolve(relative);
        await replaceFile(file, snapshot.content, this.probes, condition);
    }

    public async writeIfUnchanged(
        relative: string,
        expected: Uint8Array | undefined,
        snapshot: FileSnapshot,
        _folders?: FolderChanges,
        recordPublication?: RecordPublication
    ): Promise<void> {
        return this.write(relative, snapshot, { expected, recordPublication });
    }

    public async atomicUpdateText(
        relative: string,
        updater: (current: TextWithCursors) => TextWithCursors,
        recordPublication?: RecordPublication
    ): Promise<string> {
        const file = await this.resolve(relative);
        const snapshot = await this.read(relative);

        if (!snapshot) {
            throw new LocalChangesDuringReconciliation(relative);
        }

        const expected = snapshot.content;
        const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
            expected
        );
        this.probes.checkpoint?.(`native:text-read:${relative}`);

        const result = updater({ text, cursors: [] });
        if (text !== result.text) {
            await replaceFile(file, result.text, this.probes, {
                expected,
                recordPublication
            });
        }

        return result.text;
    }

    public async deleteFile(
        relative: string,
        expected?: Uint8Array | string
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

        if (typeof expected === "string") {
            if (hashFile(absolute) !== expected) {
                throw new LocalChangesDuringReconciliation(relative);
            }
        } else if (expected !== undefined) {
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

        rmSync(absolute, { force: true });
        flush(path.dirname(absolute), true);
    }

    public async deleteIfUnchanged(
        relative: string,
        expected: Uint8Array
    ): Promise<void> {
        return this.deleteFile(relative, expected);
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
        const source = await this.resolve(from);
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

    protected async resolve(
        relative: string,
        recovering = false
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

            if (!entry.isDirectory() && !isIndependentFile(entry)) {
                if (
                    recovering &&
                    current === absolute &&
                    entry.isFile() &&
                    entry.nlink === 2n &&
                    recoverStagedLink(absolute, entry)
                ) {
                    continue;
                }

                throw unsupportedEntry(current);
            }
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
        publicationId: identity(entry),
        fingerprint: `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`
    };
}
