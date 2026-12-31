import {
    type DocumentId,
    parseDocumentId,
    parseLocalPath,
    parseRelativePath,
    parseContentHash,
    parseVaultUpdateId,
    type RelativePath,
    documentKeys,
    documentEntries
} from "../domain";
import { SyncError } from "../errors/errors";
import type { FilePolicy } from "../persistence/settings";
import type { SyncJournal } from "../persistence/journal";
import {
    documentIds,
    withoutFile,
    type Checkpoint,
    type DocState,
    type RemoteDocMeta,
    type SyncSnapshot
} from "../persistence/state";
import type { VaultSnapshot } from "../services/http-response";
import {
    PathIndex,
    pathsConflict,
    validatePortablePaths
} from "../utils/portable-path";

export type FileManifestEntries = Record<DocumentId, RelativePath>;

export interface Manifest extends Readonly<Checkpoint> {
    readonly remoteDocs: SyncSnapshot["remoteDocs"];
    readonly ignoredFiles: ReadonlySet<RelativePath>;
    readonly displaced?: ReadonlyMap<RelativePath, RelativePath>;
    readonly excluded: ReadonlySet<DocumentId>;
    readonly blockedDownloads?: readonly RelativePath[];
}

export interface ScanExclusions {
    documents: ReadonlySet<DocumentId>;
    displaced: ReadonlyMap<RelativePath, RelativePath>;
    excludesPath: (path: RelativePath, size?: number) => boolean;
    blockedDownloads?: readonly RelativePath[];
}

export function indexSnapshot(
    snapshot: VaultSnapshot
): SyncSnapshot["remoteDocs"] {
    const remoteDocs: Record<DocumentId, RemoteDocMeta> = {};

    for (const doc of snapshot.documents) {
        const id = parseDocumentId(doc.documentId);
        if (Object.hasOwn(remoteDocs, id)) {
            throw SyncError.protocol(
                "Duplicate document ID in the server snapshot.",
                "automatic"
            );
        }

        remoteDocs[id] = remoteDocMeta(doc);
    }

    validatePortablePaths(Object.values(remoteDocs).map((doc) => doc.path));

    return remoteDocs;
}

export function remoteDocMeta({
    path,
    version,
    contentVersion,
    contentSize,
    contentHash,
    userId
}: RemoteDocMeta): RemoteDocMeta {
    return {
        path: parseRelativePath(path),
        version: parseVaultUpdateId(version),
        contentVersion: parseVaultUpdateId(contentVersion),
        contentSize,
        userId,
        contentHash: parseContentHash(contentHash)
    };
}

// Excluded documents keep their contents. Children travelling with a folder
// do not reserve the incoming filename or participate in individual transfers.
export function documentExclusions(
    state: SyncSnapshot,
    remoteDocs: Readonly<Record<DocumentId, RemoteDocMeta>>,
    policy: Pick<FilePolicy, "isIgnored" | "isOversized"> &
        Partial<Pick<FilePolicy, "containsMetadata">>,
    ignoredFiles: ReadonlySet<RelativePath> = new Set(),
    recovering?: ReadonlySet<RelativePath>
): ScanExclusions {
    const excluded = new Set<DocumentId>();
    const protectedPaths = new PathIndex();
    const incoming = new Set<RelativePath>();
    const displaced = new Map<RelativePath, RelativePath>();
    const blockedDownloads: RelativePath[] = [];

    for (const [id, remote] of documentEntries(remoteDocs)) {
        const doc = state.docs[id];
        if (
            policy.isOversized(remote.contentSize) ||
            policy.containsMetadata?.(remote.path) === true
        ) {
            protectedPaths.reserve(remote.path);
        } else if (
            (doc?.observedHash === undefined || doc.path !== remote.path) &&
            preferredPath(doc, remote) === remote.path &&
            !policy.isIgnored(remote.path)
        ) {
            incoming.add(remote.path);
        }
    }

    function displaceWithFolder(path: RelativePath): boolean {
        if (!incoming.size || recovering?.has(path) === true) {
            return false;
        }

        let parent = path;

        for (;;) {
            const slash = parent.lastIndexOf("/");
            if (slash < 0) {
                return false;
            }

            parent = parseLocalPath(parent.slice(0, slash), true);
            if (incoming.has(parent)) {
                displaced.set(path, parent);
                return true;
            }
        }
    }

    // Skipped children travel with a displaced directory. An exact match,
    // a blocked ancestor or a pending recovery still owns its path.
    for (const path of ignoredFiles) {
        if (!displaceWithFolder(path)) {
            protectedPaths.reserve(path);
        }
    }

    const excludesPath = (path: RelativePath, size?: number): boolean =>
        (size !== undefined && policy.isOversized(size)) ||
        policy.isIgnored(path) ||
        displaced.has(path) ||
        protectedPaths.conflicts(path);

    function checkDocument(id: DocumentId): void {
        const doc = state.docs[id];
        const remote = remoteDocs[id];
        const localPath = doc?.path ?? doc?.basePath;

        if (doc?.oversized) {
            excluded.add(id);
            return;
        }

        // New files move as a group with the folder. Leave tracked renames
        // and deletions to the file planner, which can free the name first.
        if (localPath !== undefined && excludesPath(localPath)) {
            if (doc?.path !== undefined) {
                displaceWithFolder(doc.path);
            }

            excluded.add(id);
            return;
        }

        if (
            !remote &&
            doc?.observedHash !== undefined &&
            doc.basePath === undefined &&
            !state.inFlight?.[id] &&
            displaceWithFolder(doc.path)
        ) {
            excluded.add(id);
            return;
        }

        if (!remote) {
            return;
        }

        // Allow a local rename out of an ignored folder if the old name is free.
        const movedOut =
            doc?.observedHash !== undefined && doc.basePath === remote.path;

        const blocked = protectedPaths.conflicts(remote.path);
        if (blocked || (!movedOut && policy.isIgnored(remote.path))) {
            excluded.add(id);
        }
    }

    const ids = documentIds(state, remoteDocs);

    for (const id of ids) {
        checkDocument(id);
    }

    if (excluded.size) {
        excludeDependentMoves(state, remoteDocs, ids, excluded, displaced);
    }

    // A policy exclusion for this file is intentional. Recovery already
    // reports its storage failures. Surface other blocked incoming paths.
    for (const id of excluded) {
        const remote = remoteDocs[id];
        if (
            remote &&
            incoming.has(remote.path) &&
            recovering?.has(remote.path) !== true &&
            (!ignoredFiles.has(remote.path) ||
                state.docs[id]?.observedHash !== undefined) &&
            protectedPaths.conflicts(remote.path)
        ) {
            blockedDownloads.push(remote.path);
        }
    }

    return {
        documents: excluded,
        displaced,
        excludesPath,
        ...(blockedDownloads.length && { blockedDownloads })
    };
}

export function reconcileManifest(
    state: SyncSnapshot,
    { remoteDocs, excluded, ignoredFiles, displaced }: Manifest
): FileManifestEntries {
    const paths: FileManifestEntries = {};
    const occupied = new PathIndex();
    const retained: [DocumentId, RelativePath][] = [];
    const local: [DocumentId, RelativePath][] = [];

    for (const path of ignoredFiles) {
        if (displaced?.has(path) !== true) {
            occupied.reserve(path);
        }
    }

    // Break ties within each priority group by document ID.
    for (const id of [...documentIds(state, remoteDocs)].sort()) {
        const doc = state.docs[id];
        const remote = remoteDocs[id];

        if (excluded.has(id)) {
            // Reserve both names unless the parent directory is moving.
            if (doc?.path !== undefined) {
                paths[id] = doc.path;
                if (displaced?.has(doc.path) !== true) {
                    occupied.reserve(doc.path);
                }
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
    { remoteDocs, excluded, displaced, headEventId, stateTag }: Manifest,
    paths: Readonly<FileManifestEntries>,
    deferred: ReadonlyMap<DocumentId, RelativePath>,
    movedDirectories?: ReadonlyMap<RelativePath, RelativePath>
): void {
    const { state } = journal;

    if (remoteDocs !== state.remoteDocs) {
        for (const id of documentKeys(state.remoteDocs)) {
            if (!remoteDocs[id]) {
                journal.setRemote(id, undefined);
            }
        }

        for (const [id, remote] of documentEntries(remoteDocs)) {
            if (state.remoteDocs[id]?.version !== remote.version) {
                journal.setRemote(id, remote);
            }
        }
    }

    for (const id of documentIds(state, remoteDocs)) {
        const doc = state.docs[id];
        if (excluded.has(id)) {
            // Keep the identity and merge base. The next scan verifies the
            // contents and reapplies ignore rules before any upload.
            if (doc?.path !== undefined) {
                const from = displaced?.get(doc.path);
                const to = from && movedDirectories?.get(from);
                if (from && to) {
                    journal.setDoc(id, {
                        ...doc,
                        path: parseRelativePath(
                            to + doc.path.slice(from.length)
                        )
                    });
                }
            }

            continue;
        }

        recordDocument(
            journal,
            id,
            paths[id],
            remoteDocs[id],
            deferred.has(id)
        );
    }

    journal.advance(headEventId, stateTag);
}

function recordDocument(
    journal: SyncJournal,
    id: DocumentId,
    path: RelativePath | undefined,
    remote: RemoteDocMeta | undefined,
    deferred: boolean
): void {
    const doc = journal.state.docs[id];
    const version = deferred ? doc?.baseVersion : remote?.version;

    if (
        !(deferred && doc?.observedHash === undefined && doc?.baseContent) &&
        doc?.path === path &&
        doc?.basePath === remote?.path &&
        doc?.baseVersion === version
    ) {
        return;
    }

    const next = path === undefined ? withoutFile(doc ?? {}) : { ...doc, path };

    if (deferred && next.observedHash === undefined) {
        // A reserved destination is not evidence of shared local bytes.
        delete next.baseContent;
        delete next.discardedBranchHash;
        delete next.localId;
    }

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

// A frozen file occupies both names. Defer any move that needs one of
// them, including moves waiting on another deferred move.
function excludeDependentMoves(
    state: SyncSnapshot,
    remoteDocs: SyncSnapshot["remoteDocs"],
    ids: ReadonlySet<DocumentId>,
    excluded: Set<DocumentId>,
    displaced: ReadonlyMap<RelativePath, RelativePath>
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

        if (local !== undefined && !displaced.has(local)) {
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
