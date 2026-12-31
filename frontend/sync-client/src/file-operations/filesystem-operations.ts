import type { PathInput, PublicationId, RequestId } from "../domain";
import type { RecoveryBin } from "./recovery-bin";
import type { FileStreams } from "./streams";
import type { TextWithCursors } from "reconcile-text";
import type { FileRevision, PublicationOutcome } from "../persistence/state";
import type { FileSnapshot } from "../utils/content-utils";

export enum FileKind {
    File = "file",
    Directory = "directory"
}

export interface FileStat extends FileRevision {
    kind: FileKind;
    size: number;

    // Staged identity whose rollback produced this copy during the scan.
    rolledBack?: PublicationId;
}

// A hard link keeps the staged identity. An exclusive copy has a different
// identity, known only after publication or rollback has finished. A host
// without native file IDs can still confirm the bytes it just published.
export type RecordPublication = (
    id: PublicationId,
    outcome?: PublicationOutcome
) => Promise<void>;

export interface FileListOptions {
    root?: PathInput;
    signal?: AbortSignal;

    // A first-sync preview must leave interrupted writes and moves untouched.
    readOnly?: boolean;

    // Do not treat storage-blocked move receipts as abandoned files.
    pendingMoves?: ReadonlySet<RequestId>;

    // Check each file before including it and each directory before descending.
    skip?: (path: PathInput) => boolean;

    // Sync needs to protect blocked paths. Other callers fail on unsupported entries by default.
    unsupported?: "throw" | "report";
}

export interface FileListing {
    // Omit stat when the scanner needs to read fresh metadata.
    files: { path: PathInput; stat?: FileStat }[];
    blocked: PathInput[];

    // A vanished volume can look like a batch of user deletions.
    verifyRemoval?: (path: PathInput, publicationId: PublicationId) => void;
}

export interface FolderChanges {
    add: PathInput[];
    remove: PathInput[];
}

// Only adapters that know the exact committed revision can return its metadata.
type FileMutation = Promise<void> | Promise<FileStat | undefined>;

/** Filesystem operations act on the current user-owned namespace.
 * Paths are vault-relative. Never follow symlinks (including ancestor symlinks).
 * Only independent regular files are supported; reject hardlinks/special files.
 */
export type FileSystemOperations = FileOperations &
    (
        | (DiskPaths & (RecoverableRename | GuardedRename))
        | (PortablePaths & GuardedRename)
    );

interface FileOperations {
    readonly recovery?: RecoveryBin;

    // Preflight a replacement before creating a recovery copy. The actual
    // publication still has to check the live file again.
    checkWritable?: (path: PathInput) => Promise<void>;

    listFilesRecursively: (options?: FileListOptions) => Promise<FileListing>;

    // Return undefined on missing file.
    read: (path: PathInput) => Promise<FileSnapshot | undefined>;

    // File/directory metadata; undefined when absent.
    stat: (path: PathInput) => Promise<FileStat | undefined>;

    // Recursive, idempotent directory creation.
    createDirectory: (path: PathInput) => Promise<void>;

    // Compare the bytes at the adapter's mutation boundary. Undefined expects an absent file.
    // Only return metadata captured by the same write. A later stat may describe another edit.
    writeIfUnchanged: (
        path: PathInput,
        expected: Uint8Array | undefined,
        replacement: FileSnapshot,
        folders?: FolderChanges,
        recordPublication?: RecordPublication
    ) => FileMutation;

    deleteIfUnchanged: (path: PathInput, expected: Uint8Array) => Promise<void>;

    // Optional atomic text update (e.g. live editor buffer); otherwise use writeIfUnchanged.
    atomicUpdateText?: (
        path: PathInput,
        updater: (current: TextWithCursors) => TextWithCursors,
        recordPublication?: RecordPublication
    ) => Promise<string>;

    // Move a directory and its entire subtree to a free sibling name.
    renameDirectory: (from: PathInput, to: PathInput) => Promise<void>;

    // Remove a single directory only if it is empty. Return false if occupied.
    removeEmptyDirectory: (path: PathInput) => Promise<boolean>;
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
    listPortablePaths: (path: PathInput) => Promise<{
        files: Iterable<PathInput>;
        folders: Iterable<PathInput>;
    }>;
}

interface GuardedRename {
    // A guarded move can return the new metadata for the verified revision.
    renameIfUnchanged: (
        from: PathInput,
        to: PathInput,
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
        from: PathInput,
        to: PathInput,
        ticket: RequestId,
        recovering: boolean
    ) => Promise<boolean>;

    // Release the publication evidence after the identity commit succeeds.
    finishRename: (to: PathInput, ticket: RequestId) => Promise<void>;
}
