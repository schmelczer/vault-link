import { EMPTY_HASH } from "../consts";
import {
    FileKind,
    type FileStat,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import type { SyncJournal } from "../persistence/journal";
import {
    withDownloadedContent,
    withoutFile,
    type DocState,
    type DocumentId,
    type RelativePath,
    type SyncSnapshot
} from "../persistence/state";
import { inspectFile } from "../file-operations/streams";
import { getPathKey, isInternalPath } from "../utils/portable-path";

interface FileObservation {
    hash: string;
    fingerprint: string | undefined;
    localId: string | undefined;
}

type ScanFileSystem = Pick<
    FileSystemOperations,
    "listFilesRecursively" | "stat" | "read" | "streams"
>;

interface LocalScan {
    files: ReadonlyMap<RelativePath, FileObservation>;
    pathsById: ReadonlyMap<string, RelativePath>;
    ignoredFiles: Set<RelativePath>;
    isIgnored: (path: RelativePath) => boolean;
}

export async function scanLocal(
    fs: ScanFileSystem,
    journal: SyncJournal,
    dirtyPaths?: ReadonlySet<RelativePath>,
    initialRemote?: SyncSnapshot["remoteDocs"]
): Promise<Set<RelativePath>> {
    const scan = await scanFiles(fs, journal, dirtyPaths);

    matchFileIdentities(journal, scan, initialRemote);
    recordObservations(journal, scan.files);
    recoverFileOperations(journal, scan);

    return scan.ignoredFiles;
}

// Finish reading the disk before changing the identities used by the hash cache.
async function scanFiles(
    fs: ScanFileSystem,
    journal: Pick<SyncJournal, "files" | "cachedHash">,
    dirtyPaths?: ReadonlySet<RelativePath>
): Promise<LocalScan> {
    const { files: policy } = journal;
    const observedStats = new Map<RelativePath, FileStat>();
    const blocked = new Set<string>();

    const isIgnored = (path: RelativePath): boolean =>
        policy.isIgnored(path) || isBlocked(blocked, path);
    const ignoredFiles = new Set<RelativePath>();

    const reportedFiles = await fs.listFilesRecursively(
        "",
        (path) => {
            if (isInternalPath(path)) {
                return true;
            }

            if (!isIgnored(path)) {
                return false;
            }

            ignoredFiles.add(path);
            return true;
        },
        (path, info) => {
            if (info) {
                observedStats.set(path, info);
            } else {
                blocked.add(getPathKey(path));
                ignoredFiles.add(path);
            }
        }
    );

    const files = new Map<RelativePath, FileObservation>();
    const pathsById = new Map<string, RelativePath>();

    for (const path of reportedFiles) {
        if (isInternalPath(path)) {
            continue;
        }

        if (isIgnored(path)) {
            ignoredFiles.add(path);
            continue;
        }

        // Capture stat BEFORE read so concurrent modifications can only cause safe misses.
        const info = observedStats.get(path) ?? (await fs.stat(path));
        if (info?.kind !== FileKind.File) {
            throw new Error(`File changed during scan: ${path}`);
        }

        if (policy.isOversized(info.size)) {
            ignoredFiles.add(path);
            continue;
        }

        if (info.localId !== undefined) {
            pathsById.set(info.localId, path);
        }

        const { localId, fingerprint } = info;
        let hash =
            dirtyPaths?.has(path) === true
                ? undefined
                : journal.cachedHash(path, fingerprint);

        if (hash === undefined) {
            const snapshot = await inspectFile(fs, path);
            if (snapshot === undefined) {
                throw new Error(`File changed during scan: ${path}`);
            }

            if (policy.isOversized(snapshot.size)) {
                ignoredFiles.add(path);
                continue;
            }

            ({ hash } = snapshot);
        }

        files.set(path, { hash, fingerprint, localId });
    }

    return { files, pathsById, ignoredFiles, isIgnored };
}

function matchFileIdentities(
    journal: SyncJournal,
    scan: LocalScan,
    initialRemote?: SyncSnapshot["remoteDocs"]
): void {
    // Stable IDs take priority over paths, including when two files trade names.
    matchLocalIds(journal, scan);

    const unclaimed = new Map(scan.files);
    const missing = new Map<DocumentId, DocState>();

    for (const [id, doc] of Object.entries(journal.state.docs)) {
        if (doc.path === undefined || unclaimed.delete(doc.path)) {
            continue;
        }

        // Skipped and oversized files are still present for reconciliation.
        if (
            doc.observedHash !== undefined &&
            !scan.ignoredFiles.has(doc.path) &&
            !scan.isIgnored(doc.path)
        ) {
            missing.set(id, doc);
        }
    }

    const moves = uniqueMovesByHash(missing, unclaimed);
    const initialByPath = new Map<string, DocumentId>();

    for (const [id, { path }] of Object.entries(initialRemote ?? {})) {
        initialByPath.set(getPathKey(path), id);
    }

    // Prefer a unique move, then an unclaimed server path on first sync.
    for (const [path, { hash }] of unclaimed) {
        let id = moves.get(hash);

        if (id !== undefined) {
            missing.delete(id);
        } else if (initialByPath.size) {
            const remoteId = initialByPath.get(getPathKey(path));

            if (
                remoteId !== undefined &&
                journal.state.docs[remoteId]?.path === undefined
            ) {
                id = remoteId;
            }
        }

        id ??= crypto.randomUUID();
        journal.setDoc(id, { ...journal.state.docs[id], path });
    }

    for (const [id, doc] of missing) {
        journal.setDoc(id, withoutFile(doc));
    }
}

function matchLocalIds(
    journal: SyncJournal,
    { pathsById, isIgnored }: LocalScan
): void {
    if (!pathsById.size) {
        return;
    }

    // Displace previous owners only after all stable identities have moved.
    const claimed = new Map<RelativePath, string>();

    for (const [id, doc] of Object.entries(journal.state.docs)) {
        if (doc.localId === undefined || doc.observedHash === undefined) {
            continue;
        }

        const path = pathsById.get(doc.localId);
        if (path === undefined || isIgnored(doc.path)) {
            continue;
        }

        if (doc.path !== path) {
            journal.setDoc(id, { ...doc, path });
        }

        claimed.set(path, doc.localId);
    }

    for (const [id, doc] of Object.entries(journal.state.docs)) {
        if (
            doc.path !== undefined &&
            claimed.has(doc.path) &&
            claimed.get(doc.path) !== doc.localId
        ) {
            journal.setDoc(id, withoutFile(doc));
        }
    }
}

// Only non-empty content unique on both sides can identify a move.
function uniqueMovesByHash(
    missing: ReadonlyMap<DocumentId, DocState>,
    unclaimed: ReadonlyMap<RelativePath, FileObservation>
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

    for (const { hash } of unclaimed.values()) {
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
    files: LocalScan["files"]
): void {
    for (const [id, doc] of Object.entries(journal.state.docs)) {
        const { path } = doc;
        if (path === undefined) {
            continue;
        }

        const file = files.get(path);
        if (!file) {
            continue;
        }

        const { hash: observedHash, fingerprint } = file;
        const localId = file.localId ?? doc.localId;

        if (
            doc.observedHash === observedHash &&
            doc.fingerprint === fingerprint &&
            doc.localId === localId
        ) {
            continue;
        }

        journal.setDoc(id, {
            ...withoutFile(doc),
            path,
            observedHash,
            ...(localId !== undefined && { localId }),
            ...(fingerprint !== undefined && { fingerprint })
        });
    }
}

function recoverFileOperations(journal: SyncJournal, scan: LocalScan): void {
    for (const [id, operation] of Object.entries(
        journal.state.inFlight ?? {}
    )) {
        if (operation.kind !== "write" && operation.kind !== "delete") {
            continue;
        }

        const doc = journal.state.docs[id];
        if (!doc) {
            continue;
        }

        const { path } = doc;
        if (
            path !== undefined &&
            (scan.isIgnored(path) || scan.ignoredFiles.has(path))
        ) {
            continue;
        }

        // A write receipt proves the new merge base only when its bytes reached disk.
        if (
            operation.kind === "write" &&
            path !== undefined &&
            scan.files.get(path)?.hash === operation.resultHash
        ) {
            journal.setDoc(id, withDownloadedContent(doc, path, operation));
        }

        journal.setOperation(id, undefined);
    }
}

function isBlocked(blocked: ReadonlySet<string>, path: RelativePath): boolean {
    if (!blocked.size) {
        return false;
    }

    let prefix = getPathKey(path);

    for (;;) {
        if (blocked.has(prefix)) {
            return true;
        }

        const slash = prefix.lastIndexOf("/");
        if (slash < 0) {
            return false;
        }

        prefix = prefix.slice(0, slash);
    }
}
