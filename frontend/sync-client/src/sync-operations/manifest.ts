import type { FilePolicy } from "../persistence/settings";
import type { SyncJournal } from "../persistence/journal";
import {
    documentIds,
    withoutFile,
    type Checkpoint,
    type DocState,
    type DocumentId,
    type RelativePath,
    type RemoteDocMeta,
    type SyncSnapshot
} from "../persistence/state";
import type { VaultDocument } from "../services/types/VaultDocument";
import { PathIndex, pathsConflict } from "../utils/portable-path";

export type FileManifestEntries = Record<DocumentId, RelativePath>;

export interface Manifest extends Readonly<Checkpoint> {
    readonly remoteDocs: SyncSnapshot["remoteDocs"];
    readonly ignoredFiles: ReadonlySet<RelativePath>;
    readonly excluded: ReadonlySet<DocumentId>;
}

export interface ScanExclusions {
    documents: ReadonlySet<DocumentId>;
    excludesPath: (path: RelativePath, size?: number) => boolean;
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
    ignoredFiles?: ReadonlySet<RelativePath>
): ScanExclusions {
    const excluded = new Set<DocumentId>();
    const protectedPaths = new PathIndex(ignoredFiles);

    for (const remote of Object.values(remoteDocs)) {
        if (policy.isOversized(remote.contentSize)) {
            protectedPaths.reserve(remote.path);
        }
    }

    const excludesPath = (path: RelativePath, size?: number): boolean =>
        (size !== undefined && policy.isOversized(size)) ||
        policy.isIgnored(path) ||
        protectedPaths.conflicts(path);

    const ids = documentIds(state, remoteDocs);

    for (const id of ids) {
        const doc = state.docs[id];
        const localPath = doc?.path ?? doc?.basePath;

        if (localPath !== undefined && excludesPath(localPath)) {
            excluded.add(id);
            continue;
        }

        const remote = remoteDocs[id];
        if (!remote) {
            continue;
        }

        // Allow a local rename out of an ignored folder if the old name is free.
        const movedOut =
            doc?.observedHash !== undefined && doc.basePath === remote.path;

        if (
            protectedPaths.conflicts(remote.path) ||
            (!movedOut && policy.isIgnored(remote.path))
        ) {
            excluded.add(id);
        }
    }

    if (excluded.size) {
        excludeDependentMoves(state, remoteDocs, ids, excluded);
    }

    return { documents: excluded, excludesPath };
}

export function reconcileManifest(
    state: SyncSnapshot,
    { remoteDocs, excluded, ignoredFiles }: Manifest
): FileManifestEntries {
    const paths: FileManifestEntries = {};
    const occupied = new PathIndex(ignoredFiles);
    const retained: [DocumentId, RelativePath][] = [];
    const local: [DocumentId, RelativePath][] = [];

    // Break ties within each priority group by document ID.
    for (const id of [...documentIds(state, remoteDocs)].sort()) {
        const doc = state.docs[id];
        const remote = remoteDocs[id];

        if (excluded.has(id)) {
            // Freeze both names until the document becomes eligible again.
            if (doc?.path !== undefined) {
                paths[id] = doc.path;
                occupied.reserve(doc.path);
            }

            if (remote && remote.path !== doc?.path) {
                occupied.reserve(remote.path);
            }

            continue;
        }

        const path = preferredPath(doc, remote);
        if (path !== undefined) {
            const group = path === remote?.path ? retained : local;
            group.push([id, path]);
        }
    }

    // Keep server names ahead of local renames and new files.
    for (const group of [retained, local]) {
        for (const [id, path] of group) {
            paths[id] = occupied.allocate(path, id);
            occupied.reserve(paths[id]);
        }
    }

    return paths;
}

// Only acknowledge the remote namespace once every file is at its final path.
// Deferred downloads keep their previous content base.
export function recordManifest(
    journal: SyncJournal,
    { remoteDocs, excluded, headEventId, stateTag }: Manifest,
    paths: Readonly<FileManifestEntries>,
    deferred: ReadonlyMap<DocumentId, RelativePath>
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
        const version = deferred.has(id) ? doc?.baseVersion : remote?.version;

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

    journal.advance(headEventId, stateTag);
}

// A frozen file occupies both names. Defer any move that needs one of
// them, including moves waiting on another deferred move.
function excludeDependentMoves(
    state: SyncSnapshot,
    remoteDocs: SyncSnapshot["remoteDocs"],
    ids: ReadonlySet<DocumentId>,
    excluded: Set<DocumentId>
): void {
    const destinations = new PathIndex<{
        id: DocumentId;
        path: RelativePath;
    }>();

    for (const id of ids) {
        const path = preferredPath(state.docs[id], remoteDocs[id]);
        if (path !== undefined && !excluded.has(id)) {
            destinations.reserve(path, { id, path });
        }
    }

    function excludeAt(path: RelativePath): void {
        for (const target of destinations.candidates(path)) {
            if (pathsConflict(path, target.path)) {
                excluded.add(target.id);
            }
        }
    }

    // Set iteration also visits IDs added by excludeAt.
    for (const id of excluded) {
        const local = state.docs[id]?.path;
        const remote = remoteDocs[id]?.path;

        if (local !== undefined) {
            excludeAt(local);
        }

        if (remote !== undefined && remote !== local) {
            excludeAt(remote);
        }
    }
}

function preferredPath(
    doc: DocState | undefined,
    remote: RemoteDocMeta | undefined
): RelativePath | undefined {
    if (remote?.path !== doc?.basePath) {
        return remote?.path;
    }

    // A remote edit restores a local deletion but keeps a local rename.
    if (
        doc?.path === undefined &&
        remote?.contentVersion !== doc?.baseContent?.version
    ) {
        return remote?.path;
    }

    return doc?.path;
}
