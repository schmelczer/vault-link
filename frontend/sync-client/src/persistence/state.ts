import { SyncError } from "../errors/errors";
import type { VaultDocument } from "../services/types/VaultDocument";
import {
    parseStateTag,
    parseVaultUpdateId,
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
    // Only pending changes need this evidence. Older checkpoints start at 0.
    changeGeneration?: number;

    // A size exclusion has no verified hash. Remember its stat separately
    // so it never claims a document path or a spot in the hash cache.
    oversized?: FileRevision & { path: RelativePath };

    // Earlier requests can still commit against the same parent after a
    // timeout, even if a new edit (or a revert) superseded their payload.
    unconfirmed?: readonly InFlightDoc[];

    // A restore invalidates server versions. Keep the last shared digest and,
    // for a skipped file, the possible result of an interrupted clean write.
    discardedBranchHash?: ContentHash;
    discardedWriteHash?: ContentHash;
}

export interface FileRevision {
    // Stable adapter identity across edits and moves, unique within the vault.
    localId?: string;

    // A change token can be reused by a different file.
    fingerprint?: string;
    // Native replacement identity. It follows a move but can change on save.
    publicationId?: PublicationId;
}

export interface MaterializedFile extends FileRevision {
    path: RelativePath;
    observedHash: ContentHash;
}

// A missing file can still reserve a path for a pending download.
interface MissingFile {
    path?: RelativePath;
    localId?: string;
    observedHash?: never;
    fingerprint?: never;
    publicationId?: never;
}

export type DocState = DocumentBase & (MaterializedFile | MissingFile);

export type PendingOperation = InFlightDoc | LocalOperation;

// A native copy supplies its final file identity. A host that can only
// verify bytes acknowledges the staged token without persisting a file ID.
export type PublicationOutcome = "copied" | "restored" | "verified";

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

export interface InFlightDoc {
    kind: "upload";
    requestId: RequestId;
    baseStateTag: StateTag;
    parentVersion: VaultUpdateId | null;
    path: RelativePath | null;
    hash?: ContentHash;
    noHistoryAt?: StateTag;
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

export function withoutFile(doc: DocState): DocState {
    const {
        path: _path,
        observedHash: _hash,
        fingerprint: _fingerprint,
        publicationId: _publicationId,
        oversized: _oversized,
        ...base
    } = doc;

    return base;
}

export function documentIds(
    state: SyncSnapshot,
    remote: SyncSnapshot["remoteDocs"] = state.remoteDocs
): Set<DocumentId> {
    return new Set([...documentKeys(state.docs), ...documentKeys(remote)]);
}

export function requireCheckpoint(state: Partial<Checkpoint> | undefined): {
    headEventId: VaultUpdateId;
    stateTag: StateTag;
} {
    if (
        typeof state?.headEventId !== "number" ||
        typeof state.stateTag !== "string"
    ) {
        throw SyncError.protocol("Missing vault snapshot checkpoint", "manual");
    }

    return {
        headEventId: parseVaultUpdateId(state.headEventId),
        stateTag: parseStateTag(state.stateTag)
    };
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
