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
    discardedBranchHash?: string;
}

export interface MaterializedFile {
    path: RelativePath;
    observedHash: string;
    fingerprint?: string;
}

interface Placeholder {
    path: RelativePath;
    observedHash?: never;
    fingerprint?: never;
}

interface Missing {
    path?: never;
    observedHash?: never;
    fingerprint?: never;
}

export type DocState = DocumentBase & { localId?: string } & (
        | MaterializedFile
        | Placeholder
        | Missing
    );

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
    | ({ kind: "write"; path: RelativePath } & DownloadedContent)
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

export function withDownloadedContent(
    doc: DocState,
    path: RelativePath,
    content: DownloadedContent
): DocState {
    const next: DocState = {
        ...doc,
        path,
        observedHash: content.resultHash,
        baseContent: content.base,
        baseVersion: content.baseVersion
    };

    if (content.basePath !== undefined) {
        next.basePath = content.basePath;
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
