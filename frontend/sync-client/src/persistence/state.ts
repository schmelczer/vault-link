import type { FileRevision } from "../file-operations/filesystem-operations";
import { SyncError } from "../errors/errors";
import type { VaultDocument } from "../services/types/VaultDocument";
import {
    type ContentHash,
    type RequestId,
    type PublicationId,
    type DocumentId,
    type RelativePath,
    type StateTag,
    type VaultUpdateId,
    documentKeys
} from "../domain";

export interface RemoteDocMeta
    extends Pick<VaultDocument, "contentSize" | "userId"> {
    path: RelativePath;
    version: VaultUpdateId;
    contentVersion: VaultUpdateId;
    contentHash: ContentHash;
}

interface ContentBase {
    version: VaultUpdateId;
    hash: ContentHash;
}

// A content write and its rename can be acknowledged at different times.
export interface DocumentBase {
    basePath?: RelativePath;
    baseVersion?: VaultUpdateId;
    baseContent?: ContentBase;

    // Order local disappearances and possible replacements across restarts.
    // Only pending changes need this evidence.
    changeGeneration?: number;

    // A restore invalidates server versions. Keep the last shared digest and
    // the possible result of an interrupted clean write.
    discardedBranchHash?: ContentHash;
    discardedWriteHash?: ContentHash;
}

export interface MaterializedFile extends FileRevision {
    kind: "present";
    path: RelativePath;
    observedHash: ContentHash;
}

// A reserved path protects a deferred download. An absent file may
// retain its stable identity so that a later scan can recognize an undo.
type MissingFile = {
    localId?: string;
    observedHash?: never;
    fingerprint?: never;
    publicationId?: never;
} & (
    | { kind: "absent"; path?: never }
    | { kind: "reserved"; path: RelativePath }
);

export type DocState = DocumentBase & (MaterializedFile | MissingFile);

export const ABSENT: DocState = { kind: "absent" };

export type PendingOperation = UploadReceipt | LocalOperation;

// The same content metadata is used when a write completes immediately
// and when a later scan verifies its result after a restart.
export interface DownloadedContent {
    resultHash: ContentHash;
    base: ContentBase;
    baseVersion: VaultUpdateId;
    basePath?: RelativePath;
}

export type LocalOperation =
    | ({
          kind: "write";
          path: RelativePath;
          publicationId?: PublicationId;
      } & DownloadedContent)
    | { kind: "delete" }
    | {
          kind: "move";
          requestId: RequestId;
          from: RelativePath;
          path: RelativePath;
          expectedHash: ContentHash;
          remotePath?: RelativePath;
          recoverable: boolean;
      };

export interface UploadReceipt {
    kind: "upload";
    requestId: RequestId;
    baseStateTag: StateTag;
    parentVersionId: VaultUpdateId | null;
    path: RelativePath | null;
    hash?: ContentHash;
}

export interface Checkpoint {
    headEventId: VaultUpdateId;
    stateTag: StateTag;
}

export interface SyncState extends Partial<Checkpoint> {
    readonly vaultKey: string;

    // A checkpoint covering operations newer than the last complete snapshot.
    pendingStateTag?: StateTag;
    remoteDocs: Record<DocumentId, RemoteDocMeta>;
    docs: Record<DocumentId, DocState>;
    inFlight?: Record<DocumentId, PendingOperation>;
}

type DeepReadonly<T> = T extends string | number
    ? T
    : { readonly [K in keyof T]: DeepReadonly<T[K]> };

export type SyncSnapshot = DeepReadonly<SyncState>;

export function sharedContentHash(doc: DocumentBase): ContentHash | undefined {
    return doc.baseContent?.hash ?? doc.discardedBranchHash;
}

// Keep the same local fields whether the source is a stat or a stored document.
export function observedFile(
    path: RelativePath,
    observedHash: ContentHash,
    { localId, fingerprint, publicationId }: FileRevision
): MaterializedFile {
    return {
        kind: "present",
        path,
        observedHash,
        ...(localId !== undefined && { localId }),
        ...(fingerprint !== undefined && { fingerprint }),
        ...(publicationId !== undefined && { publicationId })
    };
}

// Scans and completed downloads record the same file. A verified download
// also establishes the next merge base.
export function withFile(
    doc: DocState,
    file: MaterializedFile,
    download?: DownloadedContent
): DocState {
    const next = { ...withoutFile(doc), ...file };

    if (next.discardedWriteHash === file.observedHash) {
        next.discardedBranchHash = file.observedHash;
    }

    delete next.discardedWriteHash;

    if (!download) {
        return next;
    }

    next.baseContent = download.base;
    next.baseVersion = download.baseVersion;
    if (download.basePath !== undefined) {
        next.basePath = download.basePath;
    }

    delete next.discardedBranchHash;

    // A three-way merge can still contain unpublished local changes.
    if (file.observedHash === download.base.hash) {
        delete next.changeGeneration;
    }

    return next;
}

export function withoutFile(doc: DocState): DocumentBase & MissingFile {
    const {
        path: _path,
        observedHash: _hash,
        fingerprint: _fingerprint,
        publicationId: _publicationId,
        ...base
    } = doc;

    return { ...base, kind: "absent" };
}

export function atPath(
    doc: DocState | undefined,
    path: RelativePath
): DocState {
    if (doc?.kind === "present") {
        return { ...doc, path };
    }

    return { ...doc, kind: "reserved", path };
}

export function documentIds(
    state: SyncSnapshot,
    remote: SyncSnapshot["remoteDocs"] = state.remoteDocs
): Set<DocumentId> {
    return new Set([...documentKeys(state.docs), ...documentKeys(remote)]);
}

export function requireCheckpoint({
    headEventId,
    stateTag
}: Partial<Checkpoint>): Checkpoint {
    if (headEventId === undefined || stateTag === undefined) {
        throw SyncError.protocol("Missing vault snapshot checkpoint", "manual");
    }

    return { headEventId, stateTag };
}

export function createEmptySyncState(vaultKey: string): SyncState {
    return {
        vaultKey,
        remoteDocs: {},
        docs: {}
    };
}

export function hasPendingOperations(
    inFlight: Readonly<Record<DocumentId, PendingOperation>> | undefined
): boolean {
    return inFlight !== undefined && Object.keys(inFlight).length > 0;
}

export function isSyncStateEmpty(state: SyncSnapshot): boolean {
    return (
        state.headEventId === undefined &&
        !hasPendingOperations(state.inFlight) &&
        Object.keys(state.docs).length === 0
    );
}
