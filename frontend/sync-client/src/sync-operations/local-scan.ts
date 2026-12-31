import {
    type ContentHash,
    type RelativePath,
    type RequestId,
    type PublicationId,
    type DocumentId,
    documentEntries,
    parseDocumentId,
    parseLocalPath,
    type PathInput
} from "../domain";
import { EMPTY_HASH } from "../consts";
import { SyncError } from "../errors/errors";
import {
    FileKind,
    type FileListOptions,
    type FileListing,
    type FileStat,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import type { FilePolicy } from "../persistence/settings";
import type { ClientStore } from "../persistence/store";
import type { ScanExclusions } from "./manifest";
import type { SyncJournal } from "../persistence/journal";
import {
    observedFile,
    withFile,
    withoutFile,
    type DocState,
    type DownloadedContent,
    type PendingOperation,
    type MaterializedFile,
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

type ScannedFile = MaterializedFile & Pick<FileStat, "rolledBack">;

interface LocalScan extends Pick<FileListing, "verifyRemoval"> {
    files: ReadonlyMap<RelativePath, ScannedFile>;
    oversized?: ReadonlyMap<RelativePath, FileStat>;
    pathsById: ReadonlyMap<string, RelativePath>;
    pathsByPublication: ReadonlyMap<PublicationId, RelativePath>;
    ignoredFiles: Set<RelativePath>;
    isIgnored: (path: RelativePath) => boolean;
}

interface ScanOptions {
    dirtyPaths?: ReadonlySet<RelativePath>;
    remoteDocs?: SyncSnapshot["remoteDocs"];
    historyReset?: boolean;
    verify?: boolean;
    protectedPaths?: ReadonlySet<RelativePath>;
    pendingMoves?: ReadonlySet<RequestId>;
    signal?: AbortSignal;
}

// Only edit in place when the path and file identity still match. Missing,
// newly discovered or displaced files require the global identity matcher.
// Stage all observations before touching the journal so fallback is atomic.
export async function scanEdits(
    fs: ScanFileSystem,
    store: ClientStore,
    journal: SyncJournal,
    paths: ReadonlySet<RelativePath>,
    previous: ScanExclusions,
    signal: AbortSignal
): Promise<ReadonlySet<DocumentId> | undefined> {
    const edits = new Map<DocumentId, MaterializedFile>();

    for (const path of paths) {
        signal.throwIfAborted();

        const id = store.findDocumentId(path);
        if (id === undefined || previous.documents.has(id)) {
            return undefined;
        }

        const doc = journal.state.docs[id];
        const remote = journal.state.remoteDocs[id];
        if (
            doc?.observedHash === undefined ||
            doc.path !== path ||
            doc.basePath !== path ||
            remote?.path !== path ||
            doc.baseVersion !== remote.version ||
            doc.baseContent?.version !== remote.contentVersion ||
            doc.observedHash !== doc.baseContent.hash ||
            doc.unconfirmed
        ) {
            return undefined;
        }

        // A formerly regular file may now be an unsupported entry. The full
        // listing knows how to protect it and any aliases from deletion.
        const info = await fs.stat(path).catch(() => undefined);
        signal.throwIfAborted();

        if (
            info?.kind !== FileKind.File ||
            info.localId !== doc.localId ||
            info.publicationId !== doc.publicationId ||
            previous.excludesPath(path, info.size)
        ) {
            return undefined;
        }

        // A watcher can see an edit even when the fingerprint did not change.
        const snapshot = await inspectFile(fs, path, signal);
        if (!snapshot || journal.files.isOversized(snapshot.size)) {
            return undefined;
        }

        if (
            snapshot.hash !== doc.observedHash ||
            info.fingerprint !== doc.fingerprint
        ) {
            edits.set(id, observedFile(path, snapshot.hash, info));
        }
    }

    signal.throwIfAborted();

    for (const [id, file] of edits) {
        journal.setDoc(id, withFile(journal.state.docs[id] ?? {}, file));
    }

    return new Set(edits.keys());
}

export async function scanLocal(
    fs: ScanFileSystem,
    journal: SyncJournal,
    {
        dirtyPaths,
        remoteDocs = journal.state.remoteDocs,
        historyReset = false,
        verify = false,
        protectedPaths,
        pendingMoves,
        signal
    }: ScanOptions = {}
): Promise<Set<RelativePath>> {
    const scan = await scanFiles(fs, journal, dirtyPaths, {
        ...(signal && { signal }),
        ...(pendingMoves && { pendingMoves }),
        ...(protectedPaths && { protectedPaths }),
        verify
    });
    signal?.throwIfAborted();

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

// Preview and reconciliation must protect the same skipped files and aliases.
export async function visitLocalFiles(
    fs: Pick<ScanFileSystem, "listFilesRecursively" | "stat">,
    policy: FilePolicy,
    {
        signal,
        readOnly = false,
        protectedPaths,
        pendingMoves
    }: Pick<FileListOptions, "signal" | "readOnly" | "pendingMoves"> &
        Pick<ScanOptions, "protectedPaths">,
    visit: (
        path: RelativePath,
        info: FileStat,
        ignored: Set<RelativePath>
    ) => Promise<void> | void,
    oversized?: Map<RelativePath, FileStat>
): Promise<Omit<LocalScan, "files">> {
    const ignoredFiles = new Set<RelativePath>(protectedPaths);

    const skip = (input: PathInput): boolean => {
        const path = parseLocalPath(input, true);

        // Every adapter calls this before descending into directories.
        signal?.throwIfAborted();

        if (!policy.isIgnored(path) && protectedPaths?.has(path) !== true) {
            return false;
        }

        if (!isInternalPath(path)) {
            ignoredFiles.add(path);
        }

        return true;
    };

    const listing = await fs.listFilesRecursively({
        skip,
        ...(signal && { signal }),
        readOnly,
        ...(pendingMoves && { pendingMoves }),
        unsupported: "report"
    });
    signal?.throwIfAborted();

    const blocked = new Set<string>();

    for (const input of listing.blocked) {
        const path = parseLocalPath(input, true);

        blocked.add(getPathKey(path));
        ignoredFiles.add(path);
    }

    const isBlocked = (path: RelativePath): boolean =>
        blocked.size > 0 &&
        matchesPathOrAncestor(getPathKey(path), (key) => blocked.has(key));

    const pathsById = new Map<string, RelativePath>();
    const pathsByPublication = new Map<PublicationId, RelativePath>();

    for (const { path: input, stat } of listing.files) {
        const path = parseLocalPath(input);
        signal?.throwIfAborted();

        // A blocked alias may have been discovered later in the traversal.
        if (isBlocked(path)) {
            ignoredFiles.add(path);
            continue;
        }

        // Capture stat BEFORE read so concurrent modifications can only cause safe misses.
        const info = stat ?? (await fs.stat(path));
        if (info?.kind !== FileKind.File) {
            throw SyncError.localChange(path);
        }

        // A file can move and grow past the size limit in the same scan.
        const { localId } = info;
        if (localId !== undefined) {
            pathsById.set(localId, path);
        } else if (info.publicationId !== undefined) {
            pathsByPublication.set(info.publicationId, path);
        }

        if (policy.isOversized(info.size)) {
            ignoredFiles.add(path);
            oversized?.set(path, info);
            continue;
        }

        await visit(path, info, ignoredFiles);
    }

    return {
        pathsById,
        pathsByPublication,
        ...(listing.verifyRemoval && { verifyRemoval: listing.verifyRemoval }),
        ignoredFiles,
        isIgnored: (path) => policy.isIgnored(path) || isBlocked(path)
    };
}

// When more than one local spelling can claim a remote file, require
// either the exact name or a unique match for the advertised content hash.
export function matchRemotePaths(
    paths: Iterable<RelativePath>,
    eligible: ReadonlyMap<string, DocumentId>,
    remoteDocs: SyncSnapshot["remoteDocs"],
    digest?: (path: RelativePath) => ContentHash | undefined
): Map<RelativePath, DocumentId> {
    if (!eligible.size) {
        return new Map();
    }

    const groups = new Map<DocumentId, RelativePath[]>();

    for (const path of paths) {
        const id = eligible.get(getPathKey(path));
        if (id !== undefined) {
            const group = groups.get(id) ?? [];
            group.push(path);
            groups.set(id, group);
        }
    }

    const matches = new Map<RelativePath, DocumentId>();

    for (const [id, aliases] of groups) {
        const remote = remoteDocs[id];
        if (!remote) {
            continue;
        }

        if (aliases.includes(remote.path)) {
            matches.set(remote.path, id);
            continue;
        }

        const candidates =
            aliases.length > 1
                ? aliases.filter(
                      (path) => digest?.(path) === remote.contentHash
                  )
                : aliases;
        const [path] = candidates;

        if (candidates.length === 1 && path !== undefined) {
            matches.set(path, id);
        }
    }

    return matches;
}

// Match against a single snapshot. An undefined match clears a previous owner.
export function matchFileIdentities(
    { docs, remoteDocs: previous, headEventId }: SyncSnapshot,
    scan: LocalScan,
    remoteDocs: SyncSnapshot["remoteDocs"],
    historyReset: boolean
): Map<DocumentId, RelativePath | undefined> {
    const matches = new Map<DocumentId, RelativePath | undefined>();
    const missing = new Map<DocumentId, DocState>();
    const entries = documentEntries(docs);
    const claimed = stablePathOwners(entries, scan);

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

    reclaimUndoneDeletes(entries, scan, remoteDocs, claimed, matches);

    const unclaimed = [...scan.files.values()].filter(
        (file) => !claimed.has(file.path)
    );
    const moves = uniqueMovesByHash(missing, unclaimed);
    const remoteByPath = new Map<string, DocumentId>();

    // After initial sync, only match previously skipped server paths.
    // Two new files with the same name are independent creations.
    if (unclaimed.length) {
        const initial = historyReset || headEventId === undefined;

        for (const [id, { path }] of documentEntries(remoteDocs)) {
            const skipped = !docs[id] && previous[id]?.path === path;
            const assigned = matches.has(id) ? matches.get(id) : docs[id]?.path;
            if ((initial || skipped) && assigned === undefined) {
                remoteByPath.set(getPathKey(path), id);
            }
        }
    }

    const available = matchRemotePaths(
        unclaimed.map((file) => file.path),
        remoteByPath,
        remoteDocs,
        (path) => scan.files.get(path)?.observedHash
    );

    // Prefer a unique move, then an unclaimed server path.
    for (const { path, observedHash } of unclaimed) {
        const id =
            moves.get(observedHash) ??
            available.get(path) ??
            parseDocumentId(crypto.randomUUID());
        matches.set(id, path);
        missing.delete(id);
    }

    for (const id of missing.keys()) {
        matches.set(id, undefined);
    }

    return matches;
}

function reclaimUndoneDeletes(
    entries: readonly [DocumentId, DocState][],
    scan: LocalScan,
    remoteDocs: SyncSnapshot["remoteDocs"],
    claimed: Map<RelativePath, DocumentId>,
    matches: Map<DocumentId, RelativePath | undefined>
): void {
    // A failed delete leaves a base without a path. A verified undo can
    // reclaim that ID until the remote deletion actually commits.
    for (const [id, doc] of entries) {
        const path = doc.basePath;
        if (
            doc.path !== undefined ||
            path === undefined ||
            claimed.has(path) ||
            !remoteDocs[id]
        ) {
            continue;
        }

        const file = scan.files.get(path);
        if (
            file &&
            (file.observedHash === doc.baseContent?.hash ||
                (file.localId !== undefined && file.localId === doc.localId))
        ) {
            matches.set(id, path);
            claimed.set(path, id);
        }
    }
}

// Finish reading the disk before changing the identities used by the hash cache.
async function scanFiles(
    fs: ScanFileSystem,
    journal: Pick<SyncJournal, "files" | "cachedHash">,
    dirtyPaths: ReadonlySet<RelativePath> | undefined,
    options: ScanOptions
): Promise<LocalScan> {
    const { signal, verify } = options;
    const { files: policy } = journal;
    const files = new Map<RelativePath, ScannedFile>();
    const oversized = new Map<RelativePath, FileStat>();

    const scan = await visitLocalFiles(
        fs,
        policy,
        options,
        async (path, info, ignored) => {
            const cached =
                verify === true || dirtyPaths?.has(path) === true
                    ? undefined
                    : journal.cachedHash(path, info);

            if (cached !== undefined) {
                files.set(path, observedFile(path, cached, info));
                return;
            }

            const snapshot = await inspectFile(fs, path, signal);
            if (snapshot === undefined) {
                throw SyncError.localChange(path);
            }

            if (policy.isOversized(snapshot.size)) {
                ignored.add(path);
                oversized.set(path, info);
                return;
            }

            const file: ScannedFile = observedFile(path, snapshot.hash, info);
            if (info.rolledBack !== undefined) {
                file.rolledBack = info.rolledBack;
            }

            files.set(path, file);
        },
        oversized
    );

    return { files, oversized, ...scan };
}

function stablePathOwners(
    entries: readonly [DocumentId, DocState][],
    { pathsById, pathsByPublication }: LocalScan
): Map<RelativePath, DocumentId> {
    const owners = new Map<RelativePath, DocumentId>();
    if (!pathsById.size && !pathsByPublication.size) {
        return owners;
    }

    for (const [id, doc] of entries) {
        if (doc.observedHash === undefined) {
            continue;
        }

        // The destination passed the scan's ignore rules even if the
        // original name is now ignored.
        const path =
            doc.localId !== undefined
                ? pathsById.get(doc.localId)
                : doc.publicationId !== undefined
                  ? pathsByPublication.get(doc.publicationId)
                  : undefined;
        if (path === undefined) {
            continue;
        }

        if (owners.has(path)) {
            throw new SyncError("Duplicate local file identity for " + path, {
                kind: "conflict",
                action: "reviewConflict",
                retry: "manual",
                path
            });
        }

        owners.set(path, id);
    }

    return owners;
}

// Only non-empty content unique on both sides can identify a move.
function uniqueMovesByHash(
    missing: ReadonlyMap<DocumentId, DocState>,
    unclaimed: readonly MaterializedFile[]
): Map<ContentHash, DocumentId | undefined> {
    const candidates = new Map<ContentHash, DocumentId | undefined>();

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

    const seen = new Set<ContentHash>();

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
    scan: LocalScan,
    historyReset: boolean
): void {
    const { files, verifyRemoval } = scan;
    const previous = new Map<RelativePath, DocumentId>();
    let latest = 0;

    for (const [id, doc] of documentEntries(journal.state.docs)) {
        latest = Math.max(latest, doc.changeGeneration ?? 0);

        if (doc.oversized) {
            previous.set(doc.oversized.path, id);
        }
    }

    const generation = changeGeneration(latest, matches);
    recordOversized(journal, scan, previous, generation);

    for (const [id, path] of matches) {
        const doc = journal.state.docs[id] ?? {};

        if (path === undefined) {
            if (doc.path !== undefined && doc.publicationId !== undefined) {
                verifyRemoval?.(doc.path, doc.publicationId);
            }

            journal.setDoc(id, {
                ...withoutFile(doc),
                changeGeneration: generation
            });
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

        const { download, preserve } = recoverWrite(
            journal.state.inFlight?.[id],
            doc,
            file,
            historyReset
        );

        if (
            !preserve &&
            !download &&
            doc.discardedWriteHash === undefined &&
            doc.path === path &&
            doc.observedHash === observedHash &&
            doc.fingerprint === fingerprint &&
            doc.publicationId === publicationId &&
            doc.localId === localId
        ) {
            continue;
        }

        const observed = observedFile(path, observedHash, file);
        const next = withFile(doc, observed, download);

        // A path match can hide a move over an existing file. An editor can
        // replace the inode or copy the new bytes over the previous file.
        if (!download && generation && possibleReplacement(doc, file)) {
            next.changeGeneration = generation;
        }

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

        if (preserve) {
            journal.fork(id);
        }
    }
}

// The local size limit applies before reading any bytes. Keep a separate
// observation per path so the next scan can distinguish an existing large
// file from a new edited move, even after a restart or a settings change.
function recordOversized(
    journal: SyncJournal,
    scan: LocalScan,
    previous: Map<RelativePath, DocumentId>,
    generation: number
): void {
    for (const [path, info] of scan.oversized ?? []) {
        const existing = previous.get(path);
        previous.delete(path);

        // Lowering the limit can exclude an unchanged, previously hashed
        // file. Its existing row already has the correct generation.
        if (journal.cachedHash(path, info) !== undefined) {
            if (existing !== undefined) {
                journal.setDoc(existing, undefined);
            }

            continue;
        }

        const id = existing ?? parseDocumentId(crypto.randomUUID());
        const prior = journal.state.docs[id]?.oversized;

        const { localId, publicationId, fingerprint } = info;
        if (
            prior &&
            prior.localId === localId &&
            prior.publicationId === publicationId &&
            prior.fingerprint === fingerprint &&
            (localId !== undefined || fingerprint !== undefined)
        ) {
            continue;
        }

        journal.setDoc(id, {
            changeGeneration: generation,
            oversized: {
                path,
                ...(localId !== undefined && { localId }),
                ...(publicationId !== undefined && { publicationId }),
                ...(fingerprint !== undefined && { fingerprint })
            }
        });
    }

    for (const [path, id] of previous) {
        if (!wasSkipped(scan, path)) {
            journal.setDoc(id, undefined);
        }
    }
}

// One generation per scan that discovers removals. A prior failed upload
// stays older than a later deletion, even when both survive many retries.
// Derive the counter from live rows so it commits with the observations.
function changeGeneration(
    latest: number,
    matches: ReadonlyMap<DocumentId, RelativePath | undefined>
): number {
    for (const path of matches.values()) {
        if (path === undefined) {
            if (latest === Number.MAX_SAFE_INTEGER) {
                throw SyncError.protocol(
                    "Local change counter exhausted",
                    "manual"
                );
            }

            return latest + 1;
        }
    }

    return latest;
}

function possibleReplacement(doc: DocState, file: MaterializedFile): boolean {
    if (doc.observedHash === undefined) {
        return true;
    }

    if (doc.localId !== undefined && file.localId !== undefined) {
        return doc.localId !== file.localId;
    }

    return (
        doc.publicationId !== file.publicationId ||
        doc.observedHash !== file.observedHash
    );
}

function recoverWrite(
    operation: PendingOperation | undefined,
    doc: DocState,
    file: ScannedFile,
    historyReset: boolean
): { download?: DownloadedContent; preserve: boolean } {
    if (operation?.kind !== "write") {
        return { preserve: false };
    }

    // A published inode can have been edited before the next scan.
    const { observedHash, publicationId } = file;
    if (
        operation.resultHash === observedHash ||
        (publicationId !== undefined &&
            publicationId === operation.publicationId)
    ) {
        return { download: operation, preserve: false };
    }

    if (doc.observedHash === undefined || historyReset) {
        return { preserve: doc.observedHash === undefined };
    }

    // Rollback can change ctime and, on a linkless volume, the inode too.
    // Accept only a restore tied to this particular write and the old bytes.
    const original =
        operation.publicationId !== undefined &&
        (file.rolledBack === operation.publicationId ||
            (publicationId !== undefined &&
                publicationId === doc.publicationId));
    const changed =
        doc.observedHash !== observedHash ||
        (doc.localId !== undefined &&
            file.localId !== undefined &&
            doc.localId !== file.localId);

    if (original || changed) {
        return { preserve: changed };
    }

    // A timestamp can repeat after an editor reverts to the old bytes.
    // Only compare change tokens for the same identified file.
    const identified =
        (doc.localId !== undefined && doc.localId === file.localId) ||
        (doc.publicationId !== undefined &&
            doc.publicationId === publicationId);

    return {
        preserve:
            !identified ||
            doc.fingerprint === undefined ||
            doc.fingerprint !== file.fingerprint ||
            (doc.publicationId !== undefined &&
                doc.publicationId !== publicationId)
    };
}

function clearScannedOperations(journal: SyncJournal, scan: LocalScan): void {
    for (const [id, operation] of documentEntries(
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
