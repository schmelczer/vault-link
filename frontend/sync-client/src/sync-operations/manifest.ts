import {
    type DocumentId,
    parseLocalPath,
    parseRelativePath,
    type RelativePath,
    documentKeys,
    documentEntries
} from "../domain";
import type { Deferral } from "./deferrals";
import { resolvePath } from "./document-policy";
import type { ClientStore } from "../persistence/store";
import type { SyncJournal } from "../persistence/journal";
import {
    ABSENT,
    atPath,
    documentIds,
    withoutFile,
    type Checkpoint,
    type RemoteDocMeta,
    type SyncSnapshot
} from "../persistence/state";
import { PathIndex, pathsConflict } from "../utils/portable-path";

export type FileManifestEntries = Record<DocumentId, RelativePath>;

export interface Manifest extends Readonly<Checkpoint> {
    readonly firstSync?: boolean;
    readonly remoteDocs: SyncSnapshot["remoteDocs"];
    readonly blockedPaths: ReadonlySet<RelativePath>;
    readonly displaced?: ReadonlyMap<RelativePath, RelativePath>;
    readonly blockedIds: ReadonlySet<DocumentId>;
    readonly blockedDownload?: RelativePath;
}

export interface Scan {
    blockedIds: ReadonlySet<DocumentId>;
    isBlocked: (path: RelativePath) => boolean;
}

// Never treat an inaccessible file as a deletion. A blocked move also
// keeps its source occupied until the filesystem is available again.
export function planScan(
    state: SyncSnapshot,
    remoteDocs: SyncSnapshot["remoteDocs"],
    store: ClientStore,
    blockedPaths: ReadonlySet<RelativePath>,
    recovering?: ReadonlySet<RelativePath>
): Scan & Pick<Manifest, "displaced" | "blockedDownload"> {
    const occupied = new PathIndex(blockedPaths);
    const blockedIds = new Set<DocumentId>();
    const incoming = new Set<RelativePath>();
    const displaced = new Map<RelativePath, RelativePath>();
    let blockedDownload: RelativePath | undefined = undefined;

    const isBlocked = (path: RelativePath): boolean =>
        store.isMetadata(path) ||
        store.containsMetadata(path) ||
        occupied.conflicts(path);

    const ids = documentIds(state, remoteDocs);
    for (const id of ids) {
        const doc = state.docs[id];
        const local = doc?.path ?? doc?.basePath;
        const remote = remoteDocs[id];

        if (
            (local !== undefined && isBlocked(local)) ||
            (remote && isBlocked(remote.path))
        ) {
            blockedIds.add(id);
        }
    }

    if (blockedIds.size) {
        blockDependentMoves(state, remoteDocs, ids, blockedIds);
    }

    for (const [id, remote] of documentEntries(remoteDocs)) {
        const doc = state.docs[id];
        if (
            (doc?.kind === "present" && doc.path === remote.path) ||
            resolvePath(doc, remote).path !== remote.path
        ) {
            continue;
        }

        if (!blockedIds.has(id)) {
            incoming.add(remote.path);
        } else if (
            !store.isMetadata(remote.path) &&
            recovering?.has(remote.path) !== true
        ) {
            blockedDownload ??= remote.path;
        }
    }

    // New children travel with the folder. Tracked children have their
    // own moves or deletions, which run before the folder is moved.
    if (incoming.size) {
        for (const [id, doc] of documentEntries(state.docs)) {
            if (
                remoteDocs[id] ||
                doc.kind !== "present" ||
                doc.basePath !== undefined ||
                state.inFlight?.[id] ||
                blockedIds.has(id)
            ) {
                continue;
            }

            const folder = displacedFolder(doc.path, incoming);
            if (folder !== undefined) {
                displaced.set(doc.path, folder);
                blockedIds.add(id);
            }
        }
    }

    return {
        blockedIds,
        isBlocked,
        displaced,
        ...(blockedDownload !== undefined && { blockedDownload })
    };
}

// Only acknowledge the remote namespace once every file is at its final path.
// Deferred downloads keep their previous content base.
export function recordManifest(
    journal: SyncJournal,
    { remoteDocs, blockedIds, displaced, headEventId, stateTag }: Manifest,
    paths: Readonly<FileManifestEntries>,
    deferred: ReadonlyMap<DocumentId, Deferral>,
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
        if (!blockedIds.has(id)) {
            recordDocument(
                journal,
                id,
                paths[id],
                remoteDocs[id],
                deferred.has(id)
            );
            continue;
        }

        // A child carried by a moved folder keeps its identity and merge base.
        const doc = state.docs[id];
        if (doc?.path === undefined) {
            continue;
        }

        const from = displaced?.get(doc.path);
        const to = from && movedDirectories?.get(from);
        if (from && to) {
            journal.setDoc(id, {
                ...doc,
                path: parseRelativePath(to + doc.path.slice(from.length))
            });
        }
    }

    journal.advance(headEventId, stateTag);
}

function displacedFolder(
    path: RelativePath,
    incoming: ReadonlySet<RelativePath>
): RelativePath | undefined {
    for (
        let slash = path.lastIndexOf("/");
        slash >= 0;
        slash = path.lastIndexOf("/", slash - 1)
    ) {
        const parent = parseLocalPath(path.slice(0, slash), true);
        if (incoming.has(parent)) {
            return parent;
        }
    }

    return undefined;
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
    const reserved = deferred && doc?.kind !== "present";

    if (
        (!reserved || !doc?.baseContent) &&
        doc?.path === path &&
        doc?.basePath === remote?.path &&
        doc?.baseVersion === version
    ) {
        return;
    }

    const next =
        path === undefined ? withoutFile(doc ?? ABSENT) : atPath(doc, path);

    if (deferred && next.kind !== "present") {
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
function blockDependentMoves(
    state: SyncSnapshot,
    remoteDocs: SyncSnapshot["remoteDocs"],
    ids: ReadonlySet<DocumentId>,
    blockedIds: Set<DocumentId>
): void {
    const destinations = new PathIndex<{
        id: DocumentId;
        path: RelativePath;
    }>();

    for (const id of ids) {
        const { path } = resolvePath(state.docs[id], remoteDocs[id]);
        if (path !== undefined && !blockedIds.has(id)) {
            destinations.reserve(path, { id, path });
        }
    }

    function blockAt(path: RelativePath): void {
        for (const target of destinations.candidates(path)) {
            if (pathsConflict(path, target.path)) {
                blockedIds.add(target.id);
            }
        }
    }

    // Set iteration also visits IDs added by blockAt.
    for (const id of blockedIds) {
        const local = state.docs[id]?.path;
        const remote = remoteDocs[id]?.path;

        if (local !== undefined) {
            blockAt(local);
        }

        if (remote !== undefined && remote !== local) {
            blockAt(remote);
        }
    }
}
