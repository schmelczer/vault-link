import type { FilePolicy } from "../persistence/settings";
import type { SyncJournal } from "../persistence/journal";
import {
    documentIds,
    withoutFile,
    type DocumentId,
    type RelativePath,
    type RemoteDocMeta,
    type SyncSnapshot
} from "../persistence/state";
import type { VaultDocument } from "../services/types/VaultDocument";
import { PathIndex } from "../utils/portable-path";

export type FileManifestEntries = Record<DocumentId, RelativePath>;

export interface Manifest {
    readonly paths: Readonly<FileManifestEntries>;
    readonly remoteDocs: SyncSnapshot["remoteDocs"];
    readonly stateTag: string | undefined;
    readonly headEventId: number | undefined;
    readonly ignoredFiles: ReadonlySet<RelativePath>;
    readonly excluded: ReadonlySet<DocumentId>;
}

export function remoteDocMeta({
    path,
    version,
    contentVersion,
    contentSize,
    userId
}: VaultDocument): RemoteDocMeta {
    return { path, version, contentVersion, contentSize, userId };
}

// Freeze both sides of an excluded document for this entire pass. In particular,
// an untracked oversized local file must protect an incoming remote path too.
export function documentExclusions(
    state: SyncSnapshot,
    remoteDocs: Readonly<Record<DocumentId, RemoteDocMeta>>,
    policy: Pick<FilePolicy, "isIgnored" | "isOversized">,
    ignoredFiles: ReadonlySet<RelativePath>
): Set<DocumentId> {
    const excluded = new Set<DocumentId>();
    const protectedPaths = new PathIndex(ignoredFiles);

    const unavailable = (path: RelativePath): boolean =>
        protectedPaths.conflict(path.split("/")) !== undefined;

    const ignored = (path: RelativePath): boolean =>
        policy.isIgnored(path) || unavailable(path);

    const oversizedPaths = new PathIndex(
        Object.values(remoteDocs)
            .filter((doc) => policy.isOversized(doc.contentSize))
            .map((doc) => doc.path)
    );

    for (const id of documentIds(state, remoteDocs)) {
        const doc = state.docs[id];
        const remote = remoteDocs[id];
        const localPath = doc?.path ?? doc?.basePath;

        if (
            (remote && policy.isOversized(remote.contentSize)) ||
            (localPath !== undefined &&
                (ignored(localPath) ||
                    oversizedPaths.conflict(localPath.split("/")) !==
                        undefined))
        ) {
            excluded.add(id);
        } else if (remote && ignored(remote.path)) {
            const movedOut =
                doc?.observedHash !== undefined &&
                doc.basePath === remote.path &&
                !unavailable(remote.path);

            if (!movedOut) {
                excluded.add(id);
            }
        }
    }

    return excluded;
}

export function resolvePaths(
    proposed: FileManifestEntries,
    remote: Readonly<Record<DocumentId, RemoteDocMeta>>,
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
            const aMatchesRemote = remote[aId]?.path === aPath;
            const bMatchesRemote = remote[bId]?.path === bPath;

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
    state: SyncSnapshot,
    remoteDocs: Readonly<Record<DocumentId, RemoteDocMeta>>,
    excluded: ReadonlySet<DocumentId>,
    ignoredFiles: ReadonlySet<RelativePath>
): FileManifestEntries {
    const proposed: FileManifestEntries = {};
    const protectedIds: DocumentId[] = [];
    const excludedServerPaths: RelativePath[] = [];

    for (const id of documentIds(state, remoteDocs)) {
        const doc = state.docs[id];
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
    }

    return resolvePaths(proposed, remoteDocs, protectedIds, [
        ...ignoredFiles,
        ...excludedServerPaths
    ]);
}

// Only acknowledge the remote namespace once every file is at its final path.
// Deferred downloads keep their previous content base.
export function recordManifest(
    journal: SyncJournal,
    { paths, remoteDocs, excluded, headEventId, stateTag }: Manifest
): void {
    const { state } = journal;

    if (remoteDocs !== state.remoteDocs) {
        for (const id of Object.keys(state.remoteDocs)) {
            if (!remoteDocs[id]) {
                journal.setRemote(id, undefined);
            }
        }

        for (const [id, remote] of Object.entries(remoteDocs)) {
            if (state.remoteDocs[id]?.version !== remote.version) {
                journal.setRemote(id, remote);
            }
        }
    }

    for (const id of documentIds(state, remoteDocs)) {
        if (excluded.has(id)) {
            continue;
        }

        const doc = state.docs[id];
        const path = paths[id];
        const remote = remoteDocs[id];
        const version =
            !remote ||
            path === undefined ||
            remote.contentVersion === doc?.baseContent?.version
                ? remote?.version
                : doc?.baseVersion;

        if (
            doc?.path === path &&
            doc?.basePath === remote?.path &&
            doc?.baseVersion === version
        ) {
            continue;
        }

        const next =
            path === undefined ? withoutFile(doc ?? {}) : { ...doc, path };

        if (remote) {
            next.basePath = remote.path;
        } else {
            delete next.basePath;
        }

        if (version === undefined) {
            delete next.baseVersion;
        } else {
            next.baseVersion = version;
        }

        journal.setDoc(id, next);
    }

    if (headEventId !== undefined && stateTag !== undefined) {
        journal.advance(headEventId, stateTag);
    }
}
