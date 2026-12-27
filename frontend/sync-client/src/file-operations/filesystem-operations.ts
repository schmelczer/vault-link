import type { FileStreams } from "./streams";
import type { TextWithCursors } from "reconcile-text";
import type { FileRevision, RelativePath } from "../persistence/state";
import type { FileSnapshot } from "../utils/content-utils";

export enum FileKind {
    File = "file",
    Directory = "directory"
}

export interface FileStat extends FileRevision {
    kind: FileKind;
    size: number;
    // Identifies the last published replacement even after in-place edits.
    publicationId?: string;
}

// Save the identity of the staged replacement before making it visible.
export type RecordPublication = (id: string) => Promise<void>;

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

export interface FolderChanges {
    add: RelativePath[];
    remove: RelativePath[];
}

// Only adapters that know the exact committed revision can return its metadata.
type FileMutation = Promise<void> | Promise<FileStat | undefined>;

/** Filesystem operations act on the current user-owned namespace.
 * Paths are vault-relative. Never follow symlinks (including ancestor symlinks).
 * Only independent regular files are supported; reject hardlinks/special files.
 */
export type FileSystemOperations = FileOperations &
    (
        | (DiskPaths & (PlainRename | RecoverableRename | GuardedRename))
        | (PortablePaths & GuardedRename)
    );

interface FileOperations {
    listFilesRecursively: (options?: FileListOptions) => Promise<FileListing>;

    // Return undefined on missing file.
    read: (path: RelativePath) => Promise<FileSnapshot | undefined>;

    // File/directory metadata; undefined when absent.
    stat: (path: RelativePath) => Promise<FileStat | undefined>;

    // Recursive, idempotent directory creation.
    createDirectory: (path: RelativePath) => Promise<void>;

    // Compare the bytes at the adapter's mutation boundary. Undefined expects an absent file.
    // Only return metadata captured by the same write. A later stat may describe another edit.
    writeIfUnchanged: (
        path: RelativePath,
        expected: Uint8Array | undefined,
        replacement: FileSnapshot,
        folders?: FolderChanges,
        recordPublication?: RecordPublication
    ) => FileMutation;

    deleteIfUnchanged: (
        path: RelativePath,
        expected: Uint8Array
    ) => Promise<void>;

    // Optional atomic text update (e.g. live editor buffer); otherwise use writeIfUnchanged.
    atomicUpdateText?: (
        path: RelativePath,
        updater: (current: TextWithCursors) => TextWithCursors,
        recordPublication?: RecordPublication
    ) => Promise<string>;

    // Move a file without replacing an existing destination.
    rename: (from: RelativePath, to: RelativePath) => Promise<void>;

    // Remove a single directory only if it is empty. Return false if occupied.
    removeEmptyDirectory: (path: RelativePath) => Promise<boolean>;
}

interface DiskPaths {
    readonly streams?: FileStreams;
    listPortablePaths?: never;
}

// Staged downloads bypass writeIfUnchanged. A virtual filesystem must commit
// explicit folder changes together with the file in both guarded operations.
interface PortablePaths {
    readonly streams?: never;

    // Return all paths that may collide with this destination or need a
    // folder spelling change. Adapters without an index can list everything.
    listPortablePaths: (path: RelativePath) => Promise<{
        files: Iterable<RelativePath>;
        folders: Iterable<RelativePath>;
    }>;
}

interface PlainRename {
    renameIfUnchanged?: never;
    recoverableRename?: never;
    finishRename?: never;
}

interface GuardedRename {
    // A guarded move can return the new metadata for the verified revision.
    renameIfUnchanged: (
        from: RelativePath,
        to: RelativePath,
        expected: FileRevision,
        folders?: FolderChanges
    ) => FileMutation;

    recoverableRename?: never;
    finishRename?: never;
}

interface RecoverableRename {
    renameIfUnchanged?: never;

    // Persist the ticket before publication. Recovery checks whether the file arrived.
    recoverableRename: (
        from: RelativePath,
        to: RelativePath,
        ticket: string,
        recovering: boolean
    ) => Promise<boolean>;

    // Release the publication evidence after the identity commit succeeds.
    finishRename: (to: RelativePath, ticket: string) => Promise<void>;
}
