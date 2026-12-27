import { EMPTY_HASH } from "../consts";
import { LocalChangesDuringReconciliation } from "../errors/errors";
import {
    FileKind,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import type { SyncJournal } from "../persistence/journal";
import {
    observedFile,
    withFile,
    withoutFile,
    type DocState,
    type DocumentId,
    type MaterializedFile,
    type RelativePath,
    type SyncSnapshot
} from "../persistence/state";
import { inspectFile } from "../file-operations/streams";
import {
    getPathKey,
    isInternalPath,
    matchesPathOrAncestor
} from "../utils/portable-path";

type ScanFileSystem = Pick<
    FileSystemOperations,
    "listFilesRecursively" | "stat" | "read" | "streams"
>;

type ScannedFile = MaterializedFile & { publicationId?: string };

interface LocalScan {
    files: ReadonlyMap<RelativePath, ScannedFile>;
    pathsById: ReadonlyMap<string, RelativePath>;
    ignoredFiles: Set<RelativePath>;
    isIgnored: (path: RelativePath) => boolean;
}

export async function scanLocal(
    fs: ScanFileSystem,
    journal: SyncJournal,
    dirtyPaths?: ReadonlySet<RelativePath>,
    remoteDocs: SyncSnapshot["remoteDocs"] = journal.state.remoteDocs,
    historyReset = false
): Promise<Set<RelativePath>> {
    const scan = await scanFiles(fs, journal, dirtyPaths);

    const matches = matchFileIdentities(
        journal.state,
        scan,
        remoteDocs,
        historyReset
    );

    recordObservations(journal, matches, scan, historyReset);
    clearScannedOperations(journal, scan);

    return scan.ignoredFiles;
}

// Finish reading the disk before changing the identities used by the hash cache.
async function scanFiles(
    fs: ScanFileSystem,
    journal: Pick<SyncJournal, "files" | "cachedHash">,
    dirtyPaths?: ReadonlySet<RelativePath>
): Promise<LocalScan> {
    const { files: policy } = journal;
    const ignoredFiles = new Set<RelativePath>();

    const skip = (path: RelativePath): boolean => {
        if (!policy.isIgnored(path)) {
            return false;
        }

        if (!isInternalPath(path)) {
            ignoredFiles.add(path);
        }

        return true;
    };

    const listing = await fs.listFilesRecursively({
        skip,
        unsupported: "report"
    });

    const blocked = new Set<string>();

    for (const path of listing.blocked) {
        blocked.add(getPathKey(path));
        ignoredFiles.add(path);
    }

    const isBlocked = (path: RelativePath): boolean =>
        blocked.size > 0 &&
        matchesPathOrAncestor(getPathKey(path), (key) => blocked.has(key));

    const files = new Map<RelativePath, ScannedFile>();
    const pathsById = new Map<string, RelativePath>();

    for (const { path, stat } of listing.files) {
        // A blocked alias may have been discovered later in the traversal.
        if (isBlocked(path)) {
            ignoredFiles.add(path);
            continue;
        }

        // Capture stat BEFORE read so concurrent modifications can only cause safe misses.
        const info = stat ?? (await fs.stat(path));
        if (info?.kind !== FileKind.File) {
            throw new LocalChangesDuringReconciliation(path);
        }

        // A file can move and grow past the size limit in the same scan.
        const { localId } = info;
        if (localId !== undefined) {
            pathsById.set(localId, path);
        }

        if (policy.isOversized(info.size)) {
            ignoredFiles.add(path);
            continue;
        }

        const cached =
            dirtyPaths?.has(path) === true
                ? undefined
                : journal.cachedHash(path, info);

        if (cached !== undefined) {
            files.set(path, observedFile(path, cached, info));
            continue;
        }

        const snapshot = await inspectFile(fs, path);
        if (snapshot === undefined) {
            throw new LocalChangesDuringReconciliation(path);
        }

        if (policy.isOversized(snapshot.size)) {
            ignoredFiles.add(path);
            continue;
        }

        const file: ScannedFile = observedFile(path, snapshot.hash, info);
        if (info.publicationId !== undefined) {
            file.publicationId = info.publicationId;
        }

        files.set(path, file);
    }

    return {
        files,
        pathsById,
        ignoredFiles,
        isIgnored: (path) => policy.isIgnored(path) || isBlocked(path)
    };
}

// Match against a single snapshot. An undefined match clears a previous owner.
function matchFileIdentities(
    { docs, remoteDocs: previous, headEventId }: SyncSnapshot,
    scan: LocalScan,
    remoteDocs: SyncSnapshot["remoteDocs"],
    historyReset: boolean
): Map<DocumentId, RelativePath | undefined> {
    const matches = new Map<DocumentId, RelativePath | undefined>();
    const missing = new Map<DocumentId, DocState>();
    const entries = Object.entries(docs);
    const claimed = stablePathOwners(entries, scan.pathsById);

    // Stable IDs take priority over paths, including when two files trade names.
    for (const [path, id] of claimed) {
        matches.set(id, path);
    }

    // Match the remaining paths before inferring moves from file contents.
    for (const [id, doc] of entries) {
        if (doc.path === undefined || matches.has(id)) {
            continue;
        }

        if (claimed.has(doc.path)) {
            // A stable ID displaced the old owner of this path.
            matches.set(id, undefined);
        } else if (scan.files.has(doc.path)) {
            matches.set(id, doc.path);
            claimed.set(doc.path, id);
        } else if (
            doc.observedHash !== undefined &&
            !wasSkipped(scan, doc.path)
        ) {
            missing.set(id, doc);
        }
    }

    const unclaimed = [...scan.files.values()].filter(
        (file) => !claimed.has(file.path)
    );
    const moves = uniqueMovesByHash(missing, unclaimed);
    const remoteByPath = new Map<string, DocumentId>();

    // After initial sync, only match previously skipped server paths.
    // Two new files with the same name are independent creations.
    if (unclaimed.length) {
        const initial = historyReset || headEventId === undefined;

        for (const [id, { path }] of Object.entries(remoteDocs)) {
            const skipped = !docs[id] && previous[id]?.path === path;
            if (initial || skipped) {
                remoteByPath.set(getPathKey(path), id);
            }
        }
    }

    function availableRemoteId(path: RelativePath): DocumentId | undefined {
        if (!remoteByPath.size) {
            return undefined;
        }

        const id = remoteByPath.get(getPathKey(path));
        if (id === undefined) {
            return undefined;
        }

        const current = matches.has(id) ? matches.get(id) : docs[id]?.path;
        return current === undefined ? id : undefined;
    }

    // Prefer a unique move, then an unclaimed server path.
    for (const { path, observedHash } of unclaimed) {
        const id =
            moves.get(observedHash) ??
            availableRemoteId(path) ??
            crypto.randomUUID();
        matches.set(id, path);
        missing.delete(id);
    }

    for (const id of missing.keys()) {
        matches.set(id, undefined);
    }

    return matches;
}

function stablePathOwners(
    entries: readonly [DocumentId, DocState][],
    pathsById: LocalScan["pathsById"]
): Map<RelativePath, DocumentId> {
    const owners = new Map<RelativePath, DocumentId>();
    if (!pathsById.size) {
        return owners;
    }

    for (const [id, doc] of entries) {
        if (doc.localId === undefined || doc.observedHash === undefined) {
            continue;
        }

        // The destination passed the scan's ignore rules even if the
        // original name is now ignored.
        const path = pathsById.get(doc.localId);
        if (path === undefined) {
            continue;
        }

        // Older clients could assign the same local ID twice after a move
        // out of an ignored folder. Prefer the current path owner.
        if (!owners.has(path) || doc.path === path) {
            owners.set(path, id);
        }
    }

    return owners;
}

// Only non-empty content unique on both sides can identify a move.
function uniqueMovesByHash(
    missing: ReadonlyMap<DocumentId, DocState>,
    unclaimed: readonly MaterializedFile[]
): Map<string, DocumentId | undefined> {
    const candidates = new Map<string, DocumentId | undefined>();

    for (const [id, doc] of missing) {
        const hash = doc.observedHash;

        if (
            doc.localId === undefined &&
            hash !== undefined &&
            hash !== EMPTY_HASH
        ) {
            candidates.set(hash, candidates.has(hash) ? undefined : id);
        }
    }

    const seen = new Set<string>();

    for (const { observedHash: hash } of unclaimed) {
        if (!candidates.has(hash)) {
            continue;
        }

        if (seen.has(hash)) {
            candidates.delete(hash);
        }

        seen.add(hash);
    }

    return candidates;
}

function recordObservations(
    journal: SyncJournal,
    matches: ReadonlyMap<DocumentId, RelativePath | undefined>,
    { files, pathsById }: LocalScan,
    historyReset: boolean
): void {
    for (const [id, path] of matches) {
        const doc = journal.state.docs[id] ?? {};

        if (path === undefined) {
            // A stale claim on a file that still exists is not a deletion.
            // Reacquire that document from the server when eligible.
            const duplicate =
                doc.localId !== undefined && pathsById.has(doc.localId);
            journal.setDoc(id, duplicate ? undefined : withoutFile(doc));
            continue;
        }

        const file = files.get(path);
        if (!file) {
            // An oversized file can still be identified by its stable ID.
            if (doc.path !== path) {
                journal.setDoc(id, { ...doc, path });
            }

            continue;
        }

        const { observedHash, fingerprint, publicationId } = file;
        const localId = file.localId ?? doc.localId;

        // The published file may have been edited before recovery. Its
        // replacement identity survives edits that change the result hash.
        const operation = journal.state.inFlight?.[id];
        const download =
            operation?.kind === "write" &&
            (operation.resultHash === observedHash ||
                (publicationId !== undefined &&
                    operation.publicationId === publicationId))
                ? operation
                : undefined;

        if (
            !download &&
            doc.discardedWriteHash === undefined &&
            doc.path === path &&
            doc.observedHash === observedHash &&
            doc.fingerprint === fingerprint &&
            doc.localId === localId
        ) {
            continue;
        }

        const observed = observedFile(path, observedHash, file);
        const next = withFile(doc, observed, download);

        // A skipped path has no shared bytes yet. Reserve the name as for
        // a deferred first download so different contents stay separate.
        if (
            !historyReset &&
            !journal.state.docs[id] &&
            journal.state.remoteDocs[id]
        ) {
            next.basePath = path;
        }

        journal.setDoc(id, next);

        // An editor can publish a replacement inode, even to revert to the
        // old bytes. Without proof of which version it edited, keep both.
        // A restored history already discards both bases.
        const edited =
            doc.observedHash !== observedHash ||
            (doc.fingerprint !== undefined &&
                doc.fingerprint !== fingerprint) ||
            (doc.localId !== undefined && doc.localId !== localId);
        if (
            operation?.kind === "write" &&
            !download &&
            (doc.observedHash === undefined || (!historyReset && edited))
        ) {
            journal.fork(id);
        }
    }
}

function clearScannedOperations(journal: SyncJournal, scan: LocalScan): void {
    for (const [id, operation] of Object.entries(
        journal.state.inFlight ?? {}
    )) {
        if (operation.kind !== "write" && operation.kind !== "delete") {
            continue;
        }

        const doc = journal.state.docs[id];
        if (doc && (doc.path === undefined || !wasSkipped(scan, doc.path))) {
            journal.setOperation(id, undefined);
        }
    }
}

function wasSkipped(scan: LocalScan, path: RelativePath): boolean {
    return scan.ignoredFiles.has(path) || scan.isIgnored(path);
}
