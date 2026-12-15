import type {
    ClientStore,
    DocumentId,
    RelativePath,
    RemoteDocMeta,
    SyncState
} from "../persistence/store";
import type { VaultDocument } from "../services/types/VaultDocument";
import { PathIndex } from "../utils/portable-path";

export type FileManifestEntries = Record<DocumentId, RelativePath>;

export function remoteDocMeta({
    path,
    version,
    contentVersion,
    contentSize,
    userId
}: VaultDocument): RemoteDocMeta {
    return { path, version, contentVersion, contentSize, userId };
}

export function remoteDocPaths(
    remoteDocs: Readonly<Record<DocumentId, RemoteDocMeta>>
): FileManifestEntries {
    const entries: FileManifestEntries = {};
    for (const [id, doc] of Object.entries(remoteDocs)) {
        entries[id] = doc.path;
    }

    return entries;
}

export function localFileManifestEntries(
    state: Readonly<SyncState>
): FileManifestEntries {
    const entries: FileManifestEntries = {};
    for (const [id, doc] of Object.entries(state.docs)) {
        if (doc.path !== undefined) {
            entries[id] = doc.path;
        }
    }

    return entries;
}

export type Exclusion = "local" | "remote" | "oversized" | "storage";

// Freeze both sides of an excluded document for this entire pass. In particular,
// an untracked oversized local file must protect an incoming remote path too.
export function documentExclusions(
    state: Readonly<SyncState>,
    remoteDocs: Readonly<Record<DocumentId, RemoteDocMeta>>,
    policy: Pick<ClientStore, "isIgnored" | "isOversized">,
    ignoredFiles: ReadonlySet<RelativePath>,
    isBlocked: (path: string) => boolean
): Map<DocumentId, Exclusion> {
    const excluded = new Map<DocumentId, Exclusion>();
    const protectedPaths = new PathIndex(ignoredFiles);
    const unavailable = (path: RelativePath): boolean =>
        isBlocked(path) ||
        protectedPaths.conflict(path.split("/")) !== undefined;
    const ignored = (path: RelativePath): boolean =>
        policy.isIgnored(path) || unavailable(path);
    const oversizedPaths = new PathIndex(
        Object.values(remoteDocs)
            .filter((doc) => policy.isOversized(doc.contentSize))
            .map((doc) => doc.path)
    );
    for (const id of new Set([
        ...Object.keys(state.docs),
        ...Object.keys(remoteDocs)
    ])) {
        const doc = state.docs[id];
        const remote = remoteDocs[id];
        const localPath = doc?.path ?? doc?.basePath;
        if (localPath !== undefined && ignored(localPath)) {
            excluded.set(id, "local");
        } else if (
            (remote && policy.isOversized(remote.contentSize)) ||
            (localPath !== undefined &&
                oversizedPaths.conflict(localPath.split("/")) !== undefined)
        ) {
            excluded.set(id, "oversized");
        } else if (remote && ignored(remote.path)) {
            const movedOut =
                doc?.observedHash !== undefined &&
                doc.path !== undefined &&
                doc.basePath === remote.path &&
                !unavailable(remote.path);
            if (!movedOut) {
                excluded.set(id, "remote");
            }
        }
    }

    return excluded;
}

export function isDocumentUpToDate(
    state: Readonly<SyncState>,
    path: RelativePath,
    id: DocumentId | undefined,
    isPathDirty: (path: RelativePath) => boolean,
    ignoredFiles: ReadonlySet<RelativePath> | undefined,
    isIgnored: (path: RelativePath) => boolean
): boolean {
    if (
        id === undefined ||
        state.headEventId === undefined ||
        state.pendingStateTag !== undefined ||
        ignoredFiles === undefined ||
        isPathDirty(path) ||
        ignoredFiles.has(path) ||
        isIgnored(path)
    ) {
        return false;
    }

    const doc = state.docs[id];
    const remote = state.remoteDocs[id];
    return (
        doc?.path === path &&
        remote?.path === path &&
        doc.baseVersion === remote.version &&
        doc.baseContent !== undefined &&
        doc.baseContent.version === remote.contentVersion &&
        doc.observedHash !== undefined &&
        doc.observedHash === doc.baseContent.hash &&
        state.inFlight?.[id] === undefined
    );
}

export function resolvePaths(
    proposed: FileManifestEntries,
    remote: FileManifestEntries,
    protectedIds: readonly DocumentId[] = [],
    reservedPaths: readonly RelativePath[] = []
): FileManifestEntries {
    const result: FileManifestEntries = {};
    for (const id of protectedIds) {
        if (proposed[id] !== undefined) {
            result[id] = proposed[id];
        }
    }

    const occupied = new PathIndex([
        ...Object.values(result),
        ...reservedPaths
    ]);
    const entries = Object.entries(proposed).sort(
        ([aId, aPath], [bId, bPath]) => {
            // Preserve remote paths first, then break ties by document ID.
            const aMatchesRemote = remote[aId] === aPath;
            const bMatchesRemote = remote[bId] === bPath;
            if (aMatchesRemote !== bMatchesRemote) {
                return aMatchesRemote ? -1 : 1;
            }

            if (aId < bId) {
                return -1;
            }

            if (aId > bId) {
                return 1;
            }

            return 0;
        }
    );

    for (const [id, path] of entries) {
        if (result[id] !== undefined) {
            continue;
        }

        result[id] = occupied.allocate(path, id);
        occupied.reserve(result[id]);
    }

    return result;
}

/**
 * Reconcile incoming remote documents against local state.
 * Excluded documents keep their local paths and freeze `doc.basePath`/`doc.baseVersion`
 * so three-way reconciliation resumes accurately when they become eligible.
 */
export function reconcileManifest(
    state: Readonly<SyncState>,
    remoteDocs: Readonly<Record<DocumentId, RemoteDocMeta>>,
    excluded: ReadonlyMap<DocumentId, Exclusion>,
    ignoredFiles: ReadonlySet<RelativePath>
): SyncState {
    const next: SyncState = structuredClone(state);
    const remoteEntries = remoteDocPaths(remoteDocs);
    const allIds = new Set([
        ...Object.keys(next.docs),
        ...Object.keys(remoteDocs)
    ]);

    const proposed: FileManifestEntries = {};
    const protectedIds: DocumentId[] = [];
    const excludedServerPaths: RelativePath[] = [];

    for (const id of allIds) {
        const doc = next.docs[id];
        const oldPath = doc?.path;
        const remoteDoc = remoteDocs[id];
        const remotePath = remoteDoc?.path;
        const remoteUnchanged =
            remotePath === doc?.basePath &&
            (oldPath !== undefined ||
                remoteDoc === undefined ||
                remoteDoc.contentVersion === doc?.baseContent?.version);
        const chosen = remoteUnchanged ? oldPath : remotePath;
        if (excluded.has(id)) {
            if (oldPath !== undefined) {
                proposed[id] = oldPath;
                protectedIds.push(id);
            }

            if (remotePath !== undefined && remotePath !== oldPath) {
                excludedServerPaths.push(remotePath);
            }

            continue;
        }

        if (chosen !== undefined) {
            proposed[id] = chosen;
        }

        if (remoteDoc !== undefined) {
            const entry = (next.docs[id] ??= {});
            entry.basePath = remoteDoc.path;
            if (
                chosen === undefined ||
                remoteDoc.contentVersion === entry.baseContent?.version
            ) {
                entry.baseVersion = remoteDoc.version;
            }
        } else if (doc) {
            delete doc.basePath;
            delete doc.baseVersion;
        }
    }

    const resolved = resolvePaths(proposed, remoteEntries, protectedIds, [
        ...ignoredFiles,
        ...excludedServerPaths
    ]);

    for (const id of allIds) {
        const path = resolved[id];
        const doc = next.docs[id];
        if (path !== undefined) {
            const entry = (next.docs[id] ??= {});
            if (entry.path !== path) {
                delete entry.fingerprint;
            }

            entry.path = path;
        } else if (doc) {
            delete doc.path;
            delete doc.observedHash;
            delete doc.fingerprint;
        }
    }

    next.remoteDocs = structuredClone(remoteDocs);
    return next;
}
