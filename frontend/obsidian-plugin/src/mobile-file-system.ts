import { FileKind, LocalChangesDuringReconciliation } from "sync-client";
import type { DataAdapter } from "obsidian";
import type {
    FileListing,
    FileListOptions,
    FileSystemOperations,
    FileSnapshot,
    TextWithCursors
} from "sync-client";

// Mobile storage delegates content updates and moves to the host adapter.
export class MobileFileSystemOperations {
    public constructor(private readonly adapter: DataAdapter) {}

    public async stat(path: string): ReturnType<FileSystemOperations["stat"]> {
        const entry = await this.adapter.stat(this.check(path));
        if (!entry) {
            return undefined;
        }

        return entry.type === "file"
            ? {
                  kind: FileKind.File,
                  size: entry.size,
                  fingerprint: `${entry.size}:${entry.mtime}:${entry.ctime}`
              }
            : {
                  kind: FileKind.Directory,
                  size: entry.size
              };
    }

    public async listFilesRecursively({
        root = "",
        skip
    }: FileListOptions = {}): Promise<FileListing> {
        const files: FileListing["files"] = [];

        const visit = async (directory: string): Promise<void> => {
            const entries = await this.adapter.list(this.check(directory));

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
            before.size !== after?.size ||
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

    public async write(
        path: string,
        snapshot: FileSnapshot,
        condition?: { expected: Uint8Array | undefined }
    ): Promise<void> {
        this.check(path);
        await this.createDirectory(path.split("/").slice(0, -1).join("/"));

        if (condition) {
            await this.checkExpected(path, condition.expected);
        }

        await this.adapter.writeBinary(
            path,
            new Uint8Array(snapshot.content).buffer
        );
    }

    public async writeIfUnchanged(
        path: string,
        expected: Uint8Array | undefined,
        snapshot: FileSnapshot
    ): Promise<void> {
        await this.write(path, snapshot, { expected });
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

    private async retireFile(
        path: string,
        expected: Uint8Array,
        destination?: string
    ): Promise<void> {
        await this.checkExpected(path, expected);

        // The host cannot compare and remove atomically. Take the source
        // out of the editor's path before the final comparison. An edit
        // that wins the rename survives under a visible recovery name.
        const folder = path.slice(0, path.lastIndexOf("/") + 1);
        const extension = /\.[^./]{1,32}$/u.exec(path)?.[0] ?? "";
        const saved = folder + "recovered-" + crypto.randomUUID() + extension;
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
