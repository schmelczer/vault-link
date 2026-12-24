import type { FileStreams } from "./streams";
import type { TextWithCursors } from "reconcile-text";
import type { RelativePath } from "../persistence/state";
import type { FileSnapshot } from "../utils/content-utils";

export enum FileKind {
    File = "file",
    Directory = "directory"
}

export interface FileStat {
    kind: FileKind;
    size: number;

    // Optional change token (e.g. ino:size:mtime:ctime) to skip re-reading unchanged files.
    fingerprint?: string;

    // Stable adapter identity across edits and moves, unique within this vault.
    localId?: string;
}

export interface FileListOptions {
    root?: RelativePath;

    // Check each file before including it and each directory before descending.
    skip?: (path: RelativePath) => boolean;

    // Sync needs to protect blocked paths. Other callers fail on unsupported entries by default.
    unsupported?: "throw" | "report";
}

export interface FileListing {
    // Omit stat when the scanner needs to read fresh metadata.
    files: { path: RelativePath; stat?: FileStat }[];
    blocked: RelativePath[];
}

// Only adapters that know the exact committed revision can return its metadata.
type FileMutation = Promise<void> | Promise<FileStat | undefined>;

/** Filesystem operations act on the current user-owned namespace.
 * Paths are vault-relative. Never follow symlinks (including ancestor symlinks).
 * Only independent regular files are supported; reject hardlinks/special files.
 */
export interface FileSystemOperations {
    readonly streams?: FileStreams;

    listFilesRecursively: (options?: FileListOptions) => Promise<FileListing>;

    // Return undefined on missing file.
    read: (path: RelativePath) => Promise<FileSnapshot | undefined>;

    // File/directory metadata; undefined when absent.
    stat: (path: RelativePath) => Promise<FileStat | undefined>;

    // Adapters with a portable namespace can also report collisions with differently spelled paths.
    findPathCollision?: (
        path: RelativePath
    ) => Promise<RelativePath | undefined>;

    // Recursive, idempotent directory creation.
    createDirectory: (path: RelativePath) => Promise<void>;

    // Compare the bytes at the adapter's mutation boundary. Undefined expects an absent file.
    // Only return metadata captured by the same write. A later stat may describe another edit.
    writeIfUnchanged: (
        path: RelativePath,
        expected: Uint8Array | undefined,
        replacement: FileSnapshot
    ) => FileMutation;

    deleteIfUnchanged: (
        path: RelativePath,
        expected: Uint8Array
    ) => Promise<void>;

    // Optional atomic text update (e.g. live editor buffer); otherwise use writeIfUnchanged.
    atomicUpdateText?: (
        path: RelativePath,
        updater: (current: TextWithCursors) => TextWithCursors
    ) => Promise<string>;

    // Move a file without replacing an existing destination.
    rename: (from: RelativePath, to: RelativePath) => Promise<void>;

    // A guarded move can return the new metadata for the verified revision.
    renameIfUnchanged?: (
        from: RelativePath,
        to: RelativePath,
        expected: Pick<FileStat, "localId" | "fingerprint">
    ) => FileMutation;

    // For copy-based moves, the caller persists this ticket before publication.
    // Recovery returns true if the intended file reached its destination.
    recoverableRename?: (
        from: RelativePath,
        to: RelativePath,
        ticket: string,
        recovering: boolean
    ) => Promise<boolean>;

    // Release the publication evidence after the identity commit succeeds.
    finishRename?: (to: RelativePath, ticket: string) => Promise<void>;

    // Remove a single directory only if it is empty. Return false if occupied.
    removeEmptyDirectory: (path: RelativePath) => Promise<boolean>;
}
