import type { TextWithCursors } from "reconcile-text";
import type { RelativePath } from "../persistence/store";
import type { FileSnapshot } from "../snapshot";

export enum FileKind {
    File = "file",
    Directory = "directory"
}

export interface FileStat {
    kind: FileKind;
    size: number;
    // Optional change token (e.g. ino:size:mtime:ctime) to skip re-reading unchanged files.
    fingerprint?: string;
}

/** Filesystem operations act on the current user-owned namespace.
 * Paths are vault-relative. Never follow symlinks (including ancestor symlinks).
 * Only independent regular files are supported; reject hardlinks/special files.
 */
export interface FileSystemOperations {
    // Reports every subdirectory, including empty ones, during the same traversal.
    listFilesRecursively: (
        root?: RelativePath,
        onDirectory?: (path: RelativePath) => void
    ) => Promise<RelativePath[]>;

    // Return undefined on missing file.
    read: (path: RelativePath) => Promise<FileSnapshot | undefined>;

    // File/directory metadata; undefined when absent.
    stat: (path: RelativePath) => Promise<FileStat | undefined>;

    // Recursive, idempotent directory creation.
    createDirectory: (path: RelativePath) => Promise<void>;

    // Create or overwrite a file, applying optional editor cursor metadata.
    write: (path: RelativePath, snapshot: FileSnapshot) => Promise<void>;

    // Optional atomic text update (e.g. live editor buffer); falls back to read + write.
    atomicUpdateText?: (
        path: RelativePath,
        updater: (current: TextWithCursors) => TextWithCursors
    ) => Promise<string>;

    // Move a file without replacing an existing destination.
    rename: (from: RelativePath, to: RelativePath) => Promise<void>;

    // Idempotently unlink one regular file.
    deleteFile: (path: RelativePath) => Promise<void>;

    // Remove a single directory only if it is empty. Return false if occupied.
    removeEmptyDirectory: (path: RelativePath) => Promise<boolean>;
}
