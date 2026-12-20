import type { FileStreams } from "./streams";
import type { TextWithCursors } from "reconcile-text";
import type { RelativePath } from "../persistence/store";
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

/** Filesystem operations act on the current user-owned namespace.
 * Paths are vault-relative. Never follow symlinks (including ancestor symlinks).
 * Only independent regular files are supported; reject hardlinks/special files.
 */
export interface FileSystemOperations {
    readonly streams?: FileStreams;

    listFilesRecursively: (
        root?: RelativePath,
        skip?: (path: RelativePath) => boolean,
        observe?: (path: RelativePath, stat?: FileStat) => void
    ) => Promise<RelativePath[]>;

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

    // Create or overwrite a file, applying optional editor cursor metadata.
    write: (path: RelativePath, snapshot: FileSnapshot) => Promise<void>;

    // Compare the bytes at the adapter's mutation boundary. Undefined expects an absent file.
    writeIfUnchanged?: (
        path: RelativePath,
        expected: Uint8Array | undefined,
        replacement: FileSnapshot
    ) => Promise<void>;

    deleteIfUnchanged?: (
        path: RelativePath,
        expected: Uint8Array
    ) => Promise<void>;

    // Optional atomic text update (e.g. live editor buffer); falls back to read + write.
    atomicUpdateText?: (
        path: RelativePath,
        updater: (current: TextWithCursors) => TextWithCursors
    ) => Promise<string>;

    // Move a file without replacing an existing destination.
    rename: (from: RelativePath, to: RelativePath) => Promise<void>;

    renameIfUnchanged?: (
        from: RelativePath,
        to: RelativePath,
        expected: Pick<FileStat, "localId" | "fingerprint">
    ) => Promise<void>;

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

    // Idempotently unlink one regular file.
    deleteFile: (path: RelativePath) => Promise<void>;

    // Remove a single directory only if it is empty. Return false if occupied.
    removeEmptyDirectory: (path: RelativePath) => Promise<boolean>;
}
