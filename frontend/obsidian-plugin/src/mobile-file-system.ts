import { FileKind } from "sync-client";
import type { DataAdapter } from "obsidian";
import type {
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

    public async listFilesRecursively(
        root = "",
        skip?: (path: string) => boolean
    ): Promise<string[]> {
        const entries = await this.adapter.list(this.check(root));
        const files = entries.files.filter((path) => !(skip?.(path) ?? false));

        for (const folder of entries.folders) {
            if (!(skip?.(folder) ?? false)) {
                files.push(...(await this.listFilesRecursively(folder, skip)));
            }
        }

        return files;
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
            !after ||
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

            if ((await this.stat(current)) === undefined) {
                try {
                    await this.adapter.mkdir(current);
                } catch (error) {
                    if (
                        (await this.stat(current))?.kind !== FileKind.Directory
                    ) {
                        throw error;
                    }
                }
            }

            if ((await this.stat(current))?.kind !== FileKind.Directory) {
                throw new Error(`Not a directory: ${current}`);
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
            !current ||
            current.content.length !== snapshot.content.length ||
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
