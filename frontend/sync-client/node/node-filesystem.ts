import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { constants, readdirSync, renameSync, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
    fileRecovery,
    parsePublicationId,
    FileKind,
    SyncError,
    type FileListing,
    type FileListOptions,
    type FileSnapshot,
    type FileStat,
    type FolderChanges,
    type RecordPublication,
    type TextWithCursors
} from "sync-client";
import {
    removeValidated,
    hashFile,
    identity,
    type NativeFileProbes
} from "./staged-files";
import {
    moveFile,
    finishMove,
    readDirectoryAfterRecovery,
    recoverStagedLink
} from "./move-recovery";
import {
    checkDestination,
    replaceFile,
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
    sameFile,
    sameVersion,
    type VaultPath
} from "./fs-utils";

export type { NativeFileProbes } from "./staged-files";

export class NodeFileSystemOperations {
    public readonly recovery = fileRecovery(
        this,
        async (source, target, digest) => {
            const from = await this.resolve(source);
            const to = await this.resolve(target);

            await fs.copyFile(
                from.absolute,
                to.absolute,
                constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
            );

            if (hashFile(to.absolute) !== digest) {
                await fs.unlink(to.absolute);
                throw SyncError.localChange(source);
            }

            flush(to.absolute);
            flush(path.dirname(to.absolute), true);
            this.probes.checkpoint?.(`native:archived:${source}`);
        }
    );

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

    public async checkWritable(relative: string): Promise<void> {
        checkDestination(await this.resolve(relative), "present");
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
        signal,
        readOnly = false,
        pendingMoves,
        unsupported = "throw"
    }: FileListOptions = {}): Promise<FileListing> {
        await this.resolve(root);

        const files: FileListing["files"] = [];
        const blocked: string[] = [];
        const directories = [root];
        const versions = new Map<string, BigIntStats>();

        for (;;) {
            signal?.throwIfAborted();

            const parent = directories.pop();
            if (parent === undefined) {
                break;
            }

            const directory = path.join(this.root, parent);
            const { names, version, rollbacks } = await listDirectory(
                directory,
                readOnly,
                pendingMoves
            );
            versions.set(directory, version);

            for (const name of names) {
                signal?.throwIfAborted();

                const relative = parent.length > 0 ? `${parent}/${name}` : name;
                if (skip?.(relative) ?? false) {
                    this.probes.skipped?.(relative);
                    continue;
                }

                if (
                    unsupported === "report" &&
                    (name.includes("\\") ||
                        (process.platform === "win32" && name.includes(":")))
                ) {
                    blocked.push(relative);
                    this.probes.unsupported?.(relative);
                    continue;
                }

                validatedParts(relative);

                const entry = await entryAt(path.join(directory, name));
                if (!entry) {
                    throw SyncError.localChange(relative);
                }

                if (entry.isDirectory()) {
                    directories.push(relative);
                } else if (isIndependentFile(entry)) {
                    // macOS stores extended attributes in adjacent AppleDouble
                    // files on exFAT. Protect them, including staging sidecars.
                    if (
                        name.startsWith("._") &&
                        (await isAppleDouble(path.join(directory, name)))
                    ) {
                        blocked.push(relative);
                        continue;
                    }

                    const stat = describe(entry);
                    const rolledBack = rollbacks.get(identity(entry));
                    if (rolledBack !== undefined) {
                        stat.rolledBack = parsePublicationId(rolledBack);
                    }

                    files.push({ path: relative, stat });
                } else if (unsupported === "report") {
                    blocked.push(relative);
                    this.probes.unsupported?.(relative);
                } else {
                    throw unsupportedEntry(relative);
                }
            }
        }

        await verifyDirectories(versions, signal);
        this.verifyRoot();
        files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

        return {
            files,
            blocked,
            verifyRemoval: (relative, id): void => {
                checkVolume(this.root, versions, relative, id);
            }
        };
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

                await alignDirectory(next, part, relative);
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
                // Windows also reports ENOENT when a file occupies the path.
                return (await entryAt(absolute)) === undefined;
            }

            if (hasCode(error, "ENOTEMPTY", "EEXIST", "ENOTDIR")) {
                return false;
            }

            throw error;
        }
    }

    public async renameDirectory(from: string, to: string): Promise<void> {
        assert(from && to && parentOf(from) === parentOf(to));

        const source = await this.resolve(from);
        const destination = await this.resolve(to);
        this.verifyRoot();

        // Keep the last check and the sibling rename in one event-loop turn.
        if (
            entryAtSync(source.absolute)?.isDirectory() !== true ||
            entryAtSync(destination.absolute)
        ) {
            throw SyncError.localChange(from);
        }

        try {
            renameSync(source.absolute, destination.absolute);
        } catch (error) {
            if (hasCode(error, "ENOENT", "EEXIST", "ENOTEMPTY", "ENOTDIR")) {
                throw SyncError.localChange(from);
            }

            throw error;
        }

        flush(path.dirname(source.absolute), true);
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
        const before = entryAtSync(file.absolute);
        const snapshot = await this.read(relative);

        if (!before || !snapshot) {
            throw SyncError.localChange(relative);
        }

        const expected = snapshot.content;
        const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
            expected
        );
        this.probes.checkpoint?.(`native:text-read:${relative}`);

        const result = updater({ text, cursors: [] });

        if (text !== result.text) {
            // No publication has started yet. Retry a concurrent edit against
            // the shared base before recording a replacement receipt.
            const current = entryAtSync(file.absolute);
            if (
                !sameVersion(before, current) ||
                before.size !== current?.size
            ) {
                throw SyncError.localChange(relative);
            }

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
                throw SyncError.localChange(relative);
            }
        } else if (expected !== undefined) {
            const live = await this.read(relative);
            if (!live) {
                return;
            }

            if (Buffer.compare(live.content, expected) !== 0) {
                throw SyncError.localChange(relative);
            }
        }

        const current = entryAtSync(absolute);
        if (!current) {
            return;
        }

        if (!sameVersion(before, current)) {
            throw SyncError.localChange(relative);
        }

        this.probes.checkpoint?.(`native:validated-unlink:${relative}`);
        removeValidated({ absolute, relative }, before, expected, this.probes);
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
            throw SyncError.localChange(to);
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

async function listDirectory(
    directory: string,
    readOnly: boolean,
    pendingMoves?: ReadonlySet<string>
): Promise<{
    names: string[];
    version: BigIntStats;
    rollbacks: Map<string, string>;
}> {
    const before = await entryAt(directory);
    if (before?.isDirectory() !== true) {
        throw SyncError.localChange();
    }

    let version = before;
    const rollbacks = new Map<string, string>();
    const names = readOnly
        ? await fs.readdir(directory)
        : await readDirectoryAfterRecovery(
              directory,
              pendingMoves,
              rollbacks,
              () => {
                  const restored = entryAtSync(directory);
                  if (!restored || !sameFile(before, restored)) {
                      throw SyncError.localChange();
                  }

                  version = restored;
              }
          );

    return { names, version, rollbacks };
}

// A move from an unvisited directory into one already listed can
// hide both names. Reject the mixed listing before inferring deletes.
async function verifyDirectories(
    versions: ReadonlyMap<string, BigIntStats>,
    signal?: AbortSignal
): Promise<void> {
    for (const [directory, before] of versions) {
        signal?.throwIfAborted();

        const after = await entryAt(directory);
        if (!sameVersion(before, after) || before.mtimeNs !== after?.mtimeNs) {
            throw SyncError.localChange();
        }
    }
}

// The publication ID starts with the device number. Compare the
// closest surviving parent, including when a whole subtree vanished.
function checkVolume(
    root: string,
    versions: ReadonlyMap<string, BigIntStats>,
    relative: string,
    publicationId: string
): void {
    const device = /^(-?\d+):\d+:-?\d+$/u.exec(publicationId)?.[1];
    if (device === undefined) {
        return;
    }

    let parent = parentOf(relative);
    while (parent && !versions.has(path.join(root, parent))) {
        parent = parentOf(parent);
    }

    const current = versions.get(path.join(root, parent));
    if (current && String(current.dev) !== device) {
        throw new SyncError(`Volume changed under “${relative}”.`, {
            kind: "storage",
            action: "checkVolume",
            retry: "automatic",
            path: relative
        });
    }
}

// A pre-existing empty directory on a case-insensitive volume must not
// turn the first download into a user-authored rename on the next scan.
async function alignDirectory(
    absolute: string,
    part: string,
    relative: string
): Promise<void> {
    const entry = await entryAt(absolute);
    if (entry?.isDirectory() !== true) {
        throw SyncError.localChange(relative);
    }

    const actual = path.basename(await fs.realpath(absolute));
    if (actual.normalize() === part.normalize()) {
        return;
    }

    const parent = path.dirname(absolute);
    const from = path.join(parent, actual);
    if (
        !sameFile(entry, entryAtSync(from)) ||
        !sameFile(entry, entryAtSync(absolute)) ||
        readdirSync(from).length
    ) {
        throw SyncError.localChange(relative);
    }

    renameSync(from, absolute);
    flush(parent, true);
}

async function isAppleDouble(absolute: string): Promise<boolean> {
    const signature = Buffer.from("00051607000200004d6163204f532058", "hex");
    const bytes = Buffer.alloc(signature.length);
    await using handle = await fs.open(
        absolute,
        constants.O_RDONLY | constants.O_NOFOLLOW
    );

    const { bytesRead } = await handle.read(bytes);

    return bytesRead === signature.length && bytes.equals(signature);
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
