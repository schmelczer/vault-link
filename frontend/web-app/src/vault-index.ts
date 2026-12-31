import type { FileStore, Entry, FileBatch } from "./vault-database";
import {
    FileKind,
    PortablePathIndex,
    type FileListing,
    type FileListOptions,
    type FileStat,
    type FolderChanges,
    validatePath
} from "sync-client/host";
import { SyncError } from "sync-client";
import { folderOf } from "./files";

export type Origin = "local" | "engine";

export interface FolderSnapshot {
    path: string;
    files: Entry[];
    folders: string[];
}

// The index changes only after the matching IndexedDB transaction commits.
export class VaultIndex {
    public readonly entries = new Map<string, Entry>();
    public readonly explicitFolders = new Set<string>();
    public readonly byId = new Map<string, Entry>();
    private readonly filePaths = new PortablePathIndex("file");
    private readonly folderPaths = new PortablePathIndex("folder");
    private totalBytes = 0;

    public constructor(
        private readonly forget: (entry: Entry, removed: boolean) => void
    ) {}

    public get files(): Entry[] {
        return [...this.entries.values()];
    }

    public get folders(): string[] {
        const paths = new Set(this.explicitFolders);

        for (const path of this.entries.keys()) {
            for (
                let dir = folderOf(path);
                dir && !paths.has(dir);
                dir = folderOf(dir)
            ) {
                paths.add(dir);
            }
        }

        return [...paths].sort((a, b) => a.localeCompare(b));
    }

    public get used(): number {
        return this.totalBytes;
    }

    public load(entries: Entry[], folders: string[]): void {
        for (const entry of entries) {
            this.index(entry);
        }

        for (const path of folders) {
            this.explicitFolders.add(path);
            this.folderPaths.add(path);
        }
    }

    public entry(id: string): Entry | undefined {
        return this.byId.get(id);
    }

    public entryAtPath(path: string): Entry | undefined {
        return this.entries.get(path);
    }

    public listFilesRecursively({ skip }: FileListOptions = {}): FileListing {
        const files: FileListing["files"] = [];

        for (const file of this.entries.values()) {
            if (skip?.(file.path) ?? false) {
                continue;
            }

            files.push({ path: file.path, stat: this.fileStat(file) });
        }

        return { files, blocked: [] };
    }

    public stat(path: string): FileStat | undefined {
        const file = this.entries.get(path);
        if (file) {
            return this.fileStat(file);
        }

        if (this.hasFolder(path)) {
            return { kind: FileKind.Directory, size: 0 };
        }

        return undefined;
    }

    public listPortablePaths(path: string): {
        files: Iterable<string>;
        folders: Iterable<string>;
    } {
        return {
            files: this.filePaths.candidates(path),
            folders: this.folderPaths.candidates(path)
        };
    }

    public checkSelection(files: Entry[]): void {
        if (!files.length || files.some((file) => !this.matches(file))) {
            throw new Error(
                files.length === 1
                    ? "The file changed. Review it and try again."
                    : "The selection changed. Review the files and try again."
            );
        }
    }

    public existing(path: string, expectedId?: string): Entry {
        const file = this.entries.get(path);

        if (!file || (expectedId !== undefined && file.id !== expectedId)) {
            throw new Error("The file has moved or was deleted.");
        }

        return file;
    }

    public validateDestination(
        path: string,
        origin: Origin,
        changes?: FolderChanges,
        from?: string
    ): void {
        // A local edit may have changed the folder records since sync chose this path.
        const paths = new Set(this.filePaths.candidates(path));
        if (from !== undefined) {
            paths.delete(from);
        }

        const folders = new Set(this.folderPaths.candidates(path));
        if (changes) {
            for (const oldPath of changes.remove) {
                if (!folders.delete(oldPath)) {
                    throw SyncError.localChange(path);
                }
            }

            for (const newPath of changes.add) {
                folders.add(newPath);
            }
        }

        try {
            validatePath(path, paths, folders);
        } catch (error) {
            if (origin === "engine") {
                throw SyncError.localChange(path);
            }

            throw error;
        }
    }

    public matches(expected: Entry): boolean {
        const file = this.entries.get(expected.path);
        return file?.id === expected.id && file.revision === expected.revision;
    }

    public fileStat(file: Entry): FileStat {
        return {
            kind: FileKind.File,
            size: file.size,
            fingerprint: file.revision,
            ...(file.publicationId !== undefined && {
                publicationId: file.publicationId
            }),
            localId: file.id
        };
    }

    public folderSnapshot(path: string): FolderSnapshot {
        const prefix = path + "/";

        return {
            path,
            files: this.files.filter((file) => file.path.startsWith(prefix)),
            folders: this.folders.filter(
                (dir) => dir === path || dir.startsWith(prefix)
            )
        };
    }

    public hasFolder(path: string): boolean {
        return this.explicitFolders.has(path) || this.hasChildren(path);
    }

    public hasChildren(
        path: string,
        except?: ReadonlyMap<string, string>
    ): boolean {
        const prefix = path + "/";

        for (const file of this.entries.keys()) {
            if (file.startsWith(prefix) && except?.has(file) !== true) {
                return true;
            }
        }

        return false;
    }

    public apply(
        { folders, removed = [] }: FileBatch,
        { changed, changes }: Awaited<ReturnType<FileStore["commit"]>>
    ): void {
        if (folders) {
            for (const path of folders.remove) {
                this.explicitFolders.delete(path);
                this.folderPaths.delete(path);
            }

            for (const path of folders.add) {
                this.explicitFolders.add(path);
                this.folderPaths.add(path);
            }
        }

        // Vacate all old spellings before indexing a batch of folder moves.
        for (const { oldPath } of changes) {
            if (oldPath !== undefined) {
                this.entries.delete(oldPath);
                this.filePaths.delete(oldPath);
            }
        }

        for (const file of removed) {
            this.forget(file, true);
            this.entries.delete(file.path);
            this.filePaths.delete(file.path);
            this.byId.delete(file.id);
            this.totalBytes -= file.size;
        }

        for (const entry of changed.values()) {
            this.index(entry);
        }
    }

    private index(entry: Entry): void {
        const prior = this.byId.get(entry.id);

        if (
            prior &&
            (prior.path !== entry.path || prior.revision !== entry.revision)
        ) {
            this.forget(prior, false);
        }

        if (prior?.path !== entry.path) {
            this.filePaths.add(entry.path);
        }

        this.totalBytes += entry.size - (prior?.size ?? 0);
        this.entries.set(entry.path, entry);
        this.byId.set(entry.id, entry);
    }
}
