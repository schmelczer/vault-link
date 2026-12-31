import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    constants,
    readdirSync,
    realpathSync,
    renameSync,
    type BigIntStats
} from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
    type RequestId,
    type PublicationId,
    FileKind,
    type FileListing,
    type FileListOptions,
    type FileSnapshot,
    type FileStat,
    type FolderChanges,
    type RecordPublication
} from "sync-client/host";
import { SyncError } from "sync-client";
import {
    capture,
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
import { replaceFile } from "./file-staging";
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
    public readonly verifyRoot: () => void;

    public constructor(
        protected readonly root: string,
        protected readonly probes: NativeFileProbes = {}
    ) {
        this.verifyRoot = pinPath(root, true);
    }

    public pathInVault(file: string): string | undefined {
        // Include aliases of both the vault and the active configuration.
        const relative = path.relative(
            realpathSync.native(this.root),
            realpathSync.native(file)
        );

        if (
            !relative ||
            relative === ".." ||
            relative.startsWith(".." + path.sep) ||
            path.isAbsolute(relative)
        ) {
            return undefined;
        }

        return relative.split(path.sep).join("/");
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
        skip,
        signal,
        readOnly = false,
        pendingMoves
    }: FileListOptions = {}): Promise<FileListing> {
        this.verifyRoot();

        const files: FileListing["files"] = [];
        const blocked: string[] = [];
        const directories = [""];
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
                    name.includes("\\") ||
                    (process.platform === "win32" && name.includes(":"))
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
                        stat.rolledBack = rolledBack;
                    }

                    files.push({ path: relative, stat });
                } else {
                    blocked.push(relative);
                    this.probes.unsupported?.(relative);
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

    public async writeIfUnchanged(
        relative: string,
        expected: Uint8Array | undefined,
        snapshot: FileSnapshot,
        _folders?: FolderChanges,
        recordPublication?: RecordPublication
    ): Promise<void> {
        await this.createDirectory(parentOf(relative));

        const file = await this.resolve(relative);
        await replaceFile(
            file,
            snapshot.content,
            expected,
            this.probes,
            recordPublication
        );
    }

    public async deleteIfUnchanged(
        relative: string,
        expected: Uint8Array | string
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

        const digest =
            typeof expected === "string"
                ? expected
                : createHash("sha256").update(expected).digest("hex");

        if (hashFile(absolute) !== digest) {
            throw SyncError.localChange(relative);
        }

        const current = entryAtSync(absolute);
        if (!current) {
            return;
        }

        if (!sameVersion(before, current)) {
            throw SyncError.localChange(relative);
        }

        this.probes.checkpoint?.(`native:validated-unlink:${relative}`);
        capture({ absolute, relative }, before, digest, undefined, this.probes);
    }

    public async recoverableRename(
        from: string,
        to: string,
        ticket: RequestId,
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

    public async finishRename(to: string, ticket: RequestId): Promise<void> {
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
    pendingMoves?: ReadonlySet<RequestId>
): Promise<{
    names: string[];
    version: BigIntStats;
    rollbacks: Map<PublicationId, PublicationId>;
}> {
    const before = await entryAt(directory);
    if (before?.isDirectory() !== true) {
        throw SyncError.localChange();
    }

    let version = before;
    const rollbacks = new Map<PublicationId, PublicationId>();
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
    publicationId: PublicationId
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
