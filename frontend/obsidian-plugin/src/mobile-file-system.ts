import {
    contentHash,
    FileKind,
    LocalChangesDuringReconciliation
} from "sync-client";
import type { DataAdapter } from "obsidian";
import type {
    FileListing,
    FileListOptions,
    FileSystemOperations,
    FileSnapshot,
    FolderChanges,
    RecordPublication,
    TextWithCursors
} from "sync-client";

// Mobile storage delegates content updates and moves to the host adapter.
export class MobileFileSystemOperations {
    private readonly writing = new Set<string>();

    public constructor(private readonly adapter: DataAdapter) {}

    public async stat(path: string): ReturnType<FileSystemOperations["stat"]> {
        const entry = await this.adapter.stat(this.check(path));
        if (!entry) {
            return undefined;
        }

        // The adapter exposes no stable file identity. Two same-size saves
        // can share both timestamps, so never reuse a digest on that evidence.
        return {
            kind: entry.type === "file" ? FileKind.File : FileKind.Directory,
            size: entry.size
        };
    }

    public async listFilesRecursively({
        root = "",
        skip,
        readOnly = false
    }: FileListOptions = {}): Promise<FileListing> {
        const files: FileListing["files"] = [];

        const visit = async (directory: string): Promise<void> => {
            let entries = await this.adapter.list(this.check(directory));

            if (!readOnly && (await this.recoverWrites(entries.files))) {
                entries = await this.adapter.list(directory);
            }

            for (const path of entries.files) {
                if (!(skip?.(path) ?? false)) {
                    files.push({ path });
                }
            }

            for (const folder of entries.folders) {
                if (!(skip?.(folder) ?? false)) {
                    await visit(folder);
                }
            }
        };

        await visit(root);

        return { files, blocked: [] };
    }

    public async read(path: string): Promise<FileSnapshot | undefined> {
        this.check(path);

        const before = await this.adapter.stat(path);
        if (!before) {
            return undefined;
        }

        if (before.type !== "file") {
            throw new Error(`Not a file: ${path}`);
        }

        const content = new Uint8Array(await this.adapter.readBinary(path));
        const after = await this.adapter.stat(path);

        if (
            after?.type !== "file" ||
            content.byteLength !== before.size ||
            before.size !== after.size ||
            before.mtime !== after.mtime ||
            before.ctime !== after.ctime
        ) {
            throw new Error(`File changed during read: ${path}`);
        }

        return { content };
    }

    public async createDirectory(path: string): Promise<void> {
        this.check(path);
        let current = "";

        for (const part of path.split("/").filter(Boolean)) {
            current = current ? `${current}/${part}` : part;

            const entry = await this.adapter.stat(current);
            if (entry?.type === "folder") {
                continue;
            }

            if (entry) {
                throw new Error(`Not a directory: ${current}`);
            }

            try {
                await this.adapter.mkdir(current);
            } catch (error) {
                // Another writer may have created the directory first.
                if ((await this.adapter.stat(current))?.type !== "folder") {
                    throw error;
                }
            }
        }
    }

    public async write(path: string, snapshot: FileSnapshot): Promise<void> {
        this.check(path);
        await this.createDirectory(path.split("/").slice(0, -1).join("/"));

        await this.adapter.writeBinary(
            path,
            new Uint8Array(snapshot.content).buffer
        );
    }

    public async writeIfUnchanged(
        path: string,
        expected: Uint8Array | undefined,
        snapshot: FileSnapshot,
        _folders?: FolderChanges,
        recordPublication?: RecordPublication
    ): Promise<void> {
        this.check(path);
        const parent = path.slice(0, path.lastIndexOf("/") + 1);
        await this.createDirectory(parent.slice(0, -1));

        const id = crypto.randomUUID();
        const staged = parent + ".vaultlink-mobiledata-" + id + ".tmp";
        const marker = parent + ".vaultlink-mobile-" + id + ".tmp";
        let saved: string | undefined = undefined;
        let settled = false;
        let published = false;
        this.writing.add(id);

        try {
            await this.write(staged, snapshot);
            await this.checkExpected(staged, snapshot.content);
            await this.checkExpected(path, expected);

            // Inspect the file actually displaced, including any save that
            // raced the rename. Only copy can publish without replacing a save.
            if (expected !== undefined) {
                // Persist the association before displacing the file. The next
                // scan must recover a crash here before inferring local moves.
                const receipt = new TextEncoder().encode(
                    JSON.stringify([
                        path.slice(parent.length),
                        await contentHash(expected),
                        await contentHash(snapshot.content)
                    ])
                );

                await this.write(marker, { content: receipt });
                await this.checkExpected(marker, receipt);

                // A rejected rename can already have moved the file. Retain
                // its name before awaiting the host so rollback can find it.
                saved = recoveryName(path, id);
                await this.adapter.rename(path, saved);
                await this.checkExpected(saved, expected);
            }

            // Once copy starts, a failed comparison could be a save *after*
            // publication, even a revert to the exact previous bytes.
            await recordPublication?.(id);

            try {
                await this.adapter.copy(staged, path);
                published = true;
            } catch (error) {
                if (await this.adapter.stat(path)) {
                    throw new LocalChangesDuringReconciliation(path);
                }

                throw error;
            }

            await this.checkExpected(path, snapshot.content);
            await recordPublication?.(id, "verified");

            if (saved !== undefined) {
                await this.checkExpected(saved, expected);
                await this.adapter.remove(saved);
            }

            settled = true;
        } catch (error) {
            if (
                !published &&
                saved !== undefined &&
                !(await this.adapter.stat(path))
            ) {
                await this.restoreDisplaced(path, saved);
            }

            settled = true;
            throw error;
        } finally {
            try {
                if (settled && expected !== undefined) {
                    await this.deleteFile(marker);
                }

                await this.deleteFile(staged);
            } finally {
                this.writing.delete(id);
            }
        }

        // The host can deliver an editor save while either removal is pending.
        // Do not acknowledge our bytes as current after another save won.
        await this.checkExpected(path, snapshot.content);
    }

    public async deleteIfUnchanged(
        path: string,
        expected: Uint8Array
    ): Promise<void> {
        await this.retireFile(path, expected);
    }

    public async atomicUpdateText(
        path: string,
        updater: (current: TextWithCursors) => TextWithCursors
    ): Promise<string> {
        return this.adapter.process(
            this.check(path),
            (text) => updater({ text, cursors: [] }).text
        );
    }

    public async renameDirectory(from: string, to: string): Promise<void> {
        if (
            !from ||
            !to ||
            (await this.stat(from))?.kind !== FileKind.Directory ||
            (await this.stat(to))
        ) {
            throw new LocalChangesDuringReconciliation(from);
        }

        await this.adapter.rename(from, to);
    }

    public async rename(from: string, to: string): Promise<void> {
        this.check(from);
        this.check(to);

        const snapshot = await this.read(from);
        if (!snapshot) {
            throw new Error(`Missing source: ${from}`);
        }

        await this.createDirectory(to.split("/").slice(0, -1).join("/"));
        // Only copy has a no-overwrite guarantee for a user-chosen path.
        await this.adapter.copy(from, to);

        await this.retireFile(from, snapshot.content, to);
    }

    public async deleteFile(path: string): Promise<void> {
        const entry = await this.stat(path);
        if (!entry) {
            return;
        }

        if (entry.kind !== FileKind.File) {
            throw new Error(`Not a file: ${path}`);
        }

        await this.adapter.remove(path);
    }

    public async removeEmptyDirectory(path: string): Promise<boolean> {
        if (!path) {
            throw new Error("Cannot remove root");
        }

        const entry = await this.stat(path);
        if (!entry) {
            return true;
        }

        if (entry.kind !== FileKind.Directory) {
            return false;
        }

        const children = await this.adapter.list(path);
        if (children.files.length || children.folders.length) {
            return false;
        }

        await this.adapter.rmdir(path, false);
        return true;
    }

    private async recoverWrites(paths: string[]): Promise<boolean> {
        let changed = false;

        for (const path of paths) {
            const match =
                /(?:^|\/)\.vaultlink-(mobile|mobiledata)-([0-9a-f-]{36})\.tmp$/u.exec(
                    path
                );
            const [, kind, id] = match ?? [];

            if (id === undefined || this.writing.has(id)) {
                continue;
            }

            if (kind === "mobile") {
                await this.recoverReplacement(path, id);
            }

            await this.deleteFile(path);
            changed = true;
        }

        return changed;
    }

    private async recoverReplacement(
        marker: string,
        id: string
    ): Promise<void> {
        const receipt = await this.read(marker);
        if (!receipt) {
            return;
        }

        // A torn marker can precede the rename. Without a valid association
        // never remove or move a visible recovery file.
        let record: unknown = undefined;

        try {
            record = JSON.parse(
                new TextDecoder("utf-8", { fatal: true }).decode(
                    receipt.content
                )
            );
        } catch {
            return;
        }

        if (!Array.isArray(record)) {
            return;
        }

        const values: unknown[] = record;
        const [name, before, after] = values;
        if (
            typeof name !== "string" ||
            name.includes("/") ||
            typeof before !== "string" ||
            typeof after !== "string"
        ) {
            return;
        }

        const path = marker.slice(0, marker.lastIndexOf("/") + 1) + name;
        const saved = recoveryName(path, id);
        const displaced = await this.read(saved);
        if (!displaced) {
            return;
        }

        const current = await this.read(path);
        if (!current) {
            await this.restoreDisplaced(path, saved);
            return;
        }

        const original = await contentHash(displaced.content);
        const live = await contentHash(current.content);

        // A complete publication or a rollback may only be missing cleanup.
        // Any other pair remains visible as two distinct versions.
        if (live === original || (live === after && original === before)) {
            await this.checkExpected(path, current.content);
            await this.checkExpected(saved, displaced.content);
            await this.adapter.remove(saved);
        }
    }

    private async restoreDisplaced(path: string, saved: string): Promise<void> {
        const original = await this.read(saved);
        if (!original) {
            return;
        }

        await this.adapter.copy(saved, path);
        await this.checkExpected(path, original.content);
        await this.checkExpected(saved, original.content);
        await this.adapter.remove(saved);
    }

    private async retireFile(
        path: string,
        expected: Uint8Array,
        destination?: string
    ): Promise<void> {
        await this.checkExpected(path, expected);

        // The host cannot compare and remove atomically. Take the source
        // out of the editor's path before the final comparison. An edit
        // that wins the rename survives under a visible recovery name.
        const saved = recoveryName(path);
        await this.adapter.rename(path, saved);

        if (destination !== undefined) {
            await this.checkExpected(destination, expected);
        }

        await this.checkExpected(saved, expected);
        await this.adapter.remove(saved);
    }

    private async checkExpected(
        path: string,
        expected: Uint8Array | undefined
    ): Promise<void> {
        const live = await this.read(path);

        if (
            live?.content.length !== expected?.length ||
            (live &&
                expected &&
                live.content.some((byte, i) => byte !== expected[i]))
        ) {
            throw new LocalChangesDuringReconciliation(path);
        }
    }

    private check(path: string): string {
        if (
            path !== "" &&
            path
                .split("/")
                .some(
                    (part) =>
                        !part ||
                        part === "." ||
                        part === ".." ||
                        part.includes("\\") ||
                        part.includes("\0")
                )
        ) {
            throw new Error(`Unsafe path: ${path}`);
        }

        return path;
    }
}

function recoveryName(path: string, id: string = crypto.randomUUID()): string {
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    const extension = /\.[^./]{1,32}$/u.exec(path)?.[0] ?? "";

    return folder + "recovered-" + id + extension;
}
