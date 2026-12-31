import type { ContentHash, PathInput } from "../domain";
import { SyncError } from "../errors/errors";
import type {
    FileSystemOperations,
    RecordPublication
} from "./filesystem-operations";
import { toHashedSnapshot, type HashedSnapshot } from "../utils/content-utils";

// A source hands off one borrowed chunk at a time. The consumer must finish
// using it before resolving so the producer can reuse its buffer.
export type Download = (consume: (chunk: Uint8Array) => void) => Promise<void>;

export interface FileDigest {
    readonly content?: never;
    size: number;
    hash: ContentHash;
}

export interface UploadSource extends FileDigest {
    pump: (write: (chunk: Uint8Array) => Promise<void>) => Promise<void>;
}

export interface StagedFile extends FileDigest {
    publish: (
        path: PathInput,
        expectedHash: ContentHash | undefined,
        recordPublication?: RecordPublication
    ) => Promise<void>;
    dispose: () => void;
}

export interface FileStreams {
    inspect: (
        path: PathInput,
        signal?: AbortSignal
    ) => Promise<UploadSource | undefined>;
    stage: (
        download: Download,
        size: number,
        currentPath?: PathInput
    ) => Promise<StagedFile>;
    delete: (path: PathInput, expectedHash: ContentHash) => Promise<void>;
}

export type LocalFile = UploadSource | (HashedSnapshot & { size: number });

// Adapters for editors supply snapshots. The CLI can use a file descriptor
// for every operation except the bounded three-way text merge.
export async function inspectFile(
    fs: Pick<FileSystemOperations, "read" | "streams">,
    path: PathInput,
    signal?: AbortSignal,
    forMerge = false
): Promise<LocalFile | undefined> {
    signal?.throwIfAborted();

    if (fs.streams && !forMerge) {
        return fs.streams.inspect(path, signal);
    }

    const file = await fs.read(path);
    signal?.throwIfAborted();

    return (
        file && { ...(await toHashedSnapshot(file)), size: file.content.length }
    );
}

export async function deleteFile(
    fs: FileSystemOperations,
    path: PathInput,
    expectedHash: ContentHash
): Promise<void> {
    if (fs.streams) {
        return fs.streams.delete(path, expectedHash);
    }

    const live = await inspectFile(fs, path);

    if (!live?.content || live.hash !== expectedHash) {
        throw SyncError.localChange(path);
    }

    await fs.deleteIfUnchanged(path, live.content);
}
