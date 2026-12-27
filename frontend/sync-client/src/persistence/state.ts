import { PermanentSyncError } from "../errors/errors";
import type { VaultDocument } from "../services/types/VaultDocument";

export type VaultUpdateId = number;
export type DocumentId = string;
export type RelativePath = string;

export type RemoteDocMeta = Pick<
    VaultDocument,
    "path" | "version" | "contentVersion" | "contentSize" | "userId"
>;

export interface ContentBase {
    version: VaultUpdateId;
    hash: string;
}

// These groups share the flat on-disk format used by existing hosts.
// A content write and its rename can be acknowledged at different times.
export interface DocumentBase {
    basePath?: RelativePath;
    baseVersion?: VaultUpdateId;
    baseContent?: ContentBase;

    // Earlier requests can still commit against the same parent after a
    // timeout, even if a new edit (or a revert) superseded their payload.
    unconfirmed?: readonly InFlightDoc[];

    // A restore invalidates server versions. Keep the last shared digest and,
    // for a skipped file, the possible result of an interrupted clean write.
    discardedBranchHash?: string;
    discardedWriteHash?: string;
}

export interface FileRevision {
    // Stable adapter identity across edits and moves, unique within the vault.
    localId?: string;

    // A change token can be reused by a different file.
    fingerprint?: string;
}

export interface MaterializedFile extends FileRevision {
    path: RelativePath;
    observedHash: string;
}

// A missing file can still reserve a path for a pending download.
interface MissingFile {
    path?: RelativePath;
    localId?: string;
    observedHash?: never;
    fingerprint?: never;
}

export type DocState = DocumentBase & (MaterializedFile | MissingFile);

export type PendingOperation = InFlightDoc | LocalOperation;

// The same content metadata is used when a write completes immediately
// and when a later scan verifies its result after a restart.
export interface DownloadedContent {
    resultHash: string;
    base: ContentBase;
    baseVersion: VaultUpdateId;
    basePath?: RelativePath;
}

export type LocalOperation =
    | ({
          kind: "write";
          path: RelativePath;
          publicationId?: string;
      } & DownloadedContent)
    | { kind: "delete" }
    | {
          kind: "move";
          requestId: string;
          from: RelativePath;
          path: RelativePath;
          expectedHash: string;
          recoverable: boolean;
      };

export interface InFlightDoc {
    kind: "upload";
    requestId: string;
    baseStateTag: string;
    parentVersion: VaultUpdateId | null;
    path: RelativePath | null;
    hash?: string;
}

export interface Checkpoint {
    headEventId: VaultUpdateId;
    stateTag: string;
}

export interface SyncState extends Partial<Checkpoint> {
    readonly vaultKey: string;

    // A checkpoint covering operations newer than the last complete snapshot.
    pendingStateTag?: string;
    remoteDocs: Record<DocumentId, RemoteDocMeta>;
    docs: Record<DocumentId, DocState>;
    inFlight?: Record<DocumentId, PendingOperation>;
}

type DeepReadonly<T> = { readonly [K in keyof T]: DeepReadonly<T[K]> };

export type SyncSnapshot = DeepReadonly<SyncState>;

export function sharedContentHash(doc: DocumentBase): string | undefined {
    return doc.baseContent?.hash ?? doc.discardedBranchHash;
}

// Keep the same local fields whether the source is a stat or a stored document.
export function observedFile(
    path: RelativePath,
    observedHash: string,
    { localId, fingerprint }: FileRevision
): MaterializedFile {
    return {
        path,
        observedHash,
        ...(localId !== undefined && { localId }),
        ...(fingerprint !== undefined && { fingerprint })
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
    return next;
}

export function withoutFile(doc: DocState): DocState {
    const {
        path: _path,
        observedHash: _hash,
        fingerprint: _fingerprint,
        ...base
    } = doc;

    return base;
}

export function documentIds(
    state: SyncSnapshot,
    remote = state.remoteDocs
): Set<DocumentId> {
    return new Set([...Object.keys(state.docs), ...Object.keys(remote)]);
}

export function requireCheckpoint(
    state: Partial<Checkpoint> | undefined
): Checkpoint {
    if (
        typeof state?.headEventId !== "number" ||
        typeof state.stateTag !== "string"
    ) {
        throw new PermanentSyncError("Missing vault snapshot checkpoint");
    }

    return { headEventId: state.headEventId, stateTag: state.stateTag };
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
