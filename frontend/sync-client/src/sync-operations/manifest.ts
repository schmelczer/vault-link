import type {
    DocState,
    DocumentId,
    RelativePath,
    RemoteDocMeta,
    SyncState
} from "../persistence/store";
import { allocatePortablePath } from "../utils/portable-path";

export type FileManifestEntries = Record<DocumentId, RelativePath>;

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

export function isDocExcluded(
    doc: Readonly<DocState> | undefined,
    remotePath: RelativePath | undefined,
    isIgnored: (path: RelativePath) => boolean,
    ignoredFiles: ReadonlySet<RelativePath>
): boolean {
    if (
        doc?.path !== undefined &&
        (isIgnored(doc.path) || ignoredFiles.has(doc.path))
    ) {
        return true;
    }

    if (remotePath !== undefined && isIgnored(remotePath)) {
        const movedOutOfIgnored =
            doc?.observedHash !== undefined &&
            doc.path !== undefined &&
            doc.basePath === remotePath;
        if (!movedOutOfIgnored) {
            return true;
        }
    }

    return (
        doc?.path === undefined &&
        doc?.basePath !== undefined &&
        isIgnored(doc.basePath)
    );
}

export function isDocumentUpToDate(
    state: Readonly<SyncState>,
    path: RelativePath,
    isPathDirty: (path: RelativePath) => boolean,
    ignoredFiles: ReadonlySet<RelativePath> | undefined,
    isIgnored: (path: RelativePath) => boolean
): boolean {
    if (
        state.headEventId === undefined ||
        ignoredFiles === undefined ||
        isPathDirty(path) ||
        ignoredFiles.has(path) ||
        isIgnored(path)
    ) {
        return false;
    }

    const entry = Object.entries(state.docs).find(
        ([, doc]) => doc.path === path
    );
    if (entry === undefined) {
        return false;
    }

    const [id, doc] = entry;
    const remote = state.remoteDocs[id];
    if (
        remote === undefined ||
        remote.path !== path ||
        doc.observedHash === undefined ||
        doc.baseContent === undefined ||
        doc.observedHash !== doc.baseContent.hash ||
        doc.baseContent.version !== remote.contentVersion ||
        doc.baseVersion !== remote.version
    ) {
        return false;
    }

    return state.inFlight?.[id] === undefined;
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

    const occupied = [...Object.values(result), ...reservedPaths];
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

        result[id] = allocatePortablePath(path, id, occupied);
        occupied.push(result[id]);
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
    isIgnored: (path: RelativePath) => boolean,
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
        const excluded =
            isDocExcluded(doc, remotePath, isIgnored, ignoredFiles) ||
            (chosen !== undefined && isIgnored(chosen));

        if (excluded) {
            if (oldPath !== undefined) {
                proposed[id] = oldPath;
                protectedIds.push(id);
            }

            if (remotePath !== undefined && remotePath !== oldPath) {
                excludedServerPaths.push(remotePath);
            }
        } else {
            if (chosen !== undefined) {
                proposed[id] = chosen;
            }

            if (chosen !== undefined || remoteDoc !== undefined) {
                const entry = (next.docs[id] ??= {});
                if (remoteDoc !== undefined) {
                    entry.basePath = remoteDoc.path;
                    if (
                        chosen === undefined ||
                        remoteDoc.contentVersion === entry.baseContent?.version
                    ) {
                        entry.baseVersion = remoteDoc.version;
                    }
                } else {
                    delete entry.basePath;
                    delete entry.baseVersion;
                }
            } else if (doc) {
                delete doc.basePath;
                delete doc.baseVersion;
            }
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
