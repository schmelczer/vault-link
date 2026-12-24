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
export class MobileFileSystemOperations implements FileSystemOperations {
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
        await this.checkExpected(path, expected);
        await this.adapter.remove(path);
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
        await this.adapter.copy(from, to);

        const current = await this.read(from);

        if (
            current?.content.length !== snapshot.content.length ||
            current.content.some((byte, i) => byte !== snapshot.content[i])
        ) {
            throw new Error(`Source changed during move: ${from}`);
        }

        await this.deleteFile(from);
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
