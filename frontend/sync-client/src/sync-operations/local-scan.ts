import {
    type DocumentId,
    type RelativePath,
    type RequestId,
    parseLocalPath
} from "../domain";
import { SyncError } from "../errors/errors";
import {
    FileKind,
    type FileListing,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import { inspectFile } from "../file-operations/streams";
import type { SyncJournal } from "../persistence/journal";
import {
    observedFile,
    withFile,
    type DocState,
    type SyncSnapshot
} from "../persistence/state";
import type { ClientStore } from "../persistence/store";
import { PathIndex } from "../utils/portable-path";
import type { Scan } from "./manifest";
import { matchFiles, type ScannedFile } from "./match-files";
import { recordScan } from "./record-scan";

type ScanFileSystem = Pick<
    FileSystemOperations,
    "listFilesRecursively" | "stat" | "read" | "streams"
>;

interface ScanOptions {
    dirtyPaths?: ReadonlySet<RelativePath>;
    remoteDocs?: SyncSnapshot["remoteDocs"];
    historyReset?: boolean;
    verify?: boolean;
    protectedPaths?: ReadonlySet<RelativePath>;
    pendingMoves?: ReadonlySet<RequestId>;
    signal?: AbortSignal;
}

interface LocalScan {
    observed: ReadonlyMap<RelativePath, ScannedFile>;
    blockedPaths: Set<RelativePath>;
    isBlocked: (path: RelativePath) => boolean;
    verifyRemoval: FileListing["verifyRemoval"];
}

export async function scanLocal(
    fs: ScanFileSystem,
    journal: SyncJournal,
    options: ScanOptions = {}
): Promise<Set<RelativePath>> {
    const { remoteDocs = journal.state.remoteDocs, historyReset = false } =
        options;

    const scan = await observeFiles(fs, journal, options);
    const matches = matchFiles(journal.state, scan, remoteDocs, historyReset);
    recordScan(journal, matches, scan, historyReset);

    return scan.blockedPaths;
}

// A watcher batch may skip the full scan only if every edit is in place.
// Validate the entire batch before updating the journal.
export async function scanEdits(
    fs: ScanFileSystem,
    store: ClientStore,
    journal: SyncJournal,
    paths: ReadonlySet<RelativePath>,
    previous: Scan,
    signal: AbortSignal
): Promise<ReadonlySet<DocumentId> | undefined> {
    const edits = new Map<DocumentId, DocState>();

    for (const path of paths) {
        signal.throwIfAborted();

        const id = store.findDocumentId(path);
        if (id === undefined || previous.blockedIds.has(id)) {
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

        // Only a full listing can identify newly blocked paths and their aliases.
        const info = await fs.stat(path).catch(() => undefined);
        signal.throwIfAborted();

        if (
            info?.kind !== FileKind.File ||
            info.localId !== doc.localId ||
            info.publicationId !== doc.publicationId
        ) {
            return undefined;
        }

        const snapshot = await inspectFile(fs, path, signal);
        if (!snapshot) {
            return undefined;
        }

        if (
            snapshot.hash !== doc.observedHash ||
            info.fingerprint !== doc.fingerprint
        ) {
            edits.set(
                id,
                withFile(doc, observedFile(path, snapshot.hash, info))
            );
        }
    }

    signal.throwIfAborted();

    for (const [id, doc] of edits) {
        journal.setDoc(id, doc);
    }

    return new Set(edits.keys());
}

async function observeFiles(
    fs: ScanFileSystem,
    journal: SyncJournal,
    { pendingMoves, protectedPaths, dirtyPaths, signal, verify }: ScanOptions
): Promise<LocalScan> {
    const blockedPaths = new Set<RelativePath>(protectedPaths);

    const listing = await fs.listFilesRecursively({
        skip(input) {
            signal?.throwIfAborted();

            const path = parseLocalPath(input, true);
            if (journal.isMetadata(path)) {
                blockedPaths.add(path);
            }

            return blockedPaths.has(path);
        },
        ...(signal && { signal }),
        ...(pendingMoves && { pendingMoves })
    });
    signal?.throwIfAborted();

    for (const input of listing.blocked) {
        blockedPaths.add(parseLocalPath(input, true));
    }

    // Finish the listing before reading any file. A later entry may block an alias.
    const blocked = new PathIndex(blockedPaths);
    const isBlocked = (path: RelativePath): boolean =>
        journal.isMetadata(path) || blocked.conflicts(path);

    const observed = new Map<RelativePath, ScannedFile>();
    for (const { path: input, stat } of listing.files) {
        signal?.throwIfAborted();

        const path = parseLocalPath(input);
        if (isBlocked(path)) {
            continue;
        }

        // Stat before reading so a later edit cannot inherit the cached hash.
        const info = stat ?? (await fs.stat(path));
        if (info?.kind !== FileKind.File) {
            throw SyncError.localChange(path);
        }

        const dirty = verify === true || dirtyPaths?.has(path) === true;
        const cached = dirty ? undefined : journal.cachedHash(path, info);
        const hash = cached ?? (await inspectFile(fs, path, signal))?.hash;
        if (hash === undefined) {
            throw SyncError.localChange(path);
        }

        const file: ScannedFile = observedFile(path, hash, info);
        if (info.rolledBack !== undefined) {
            file.rolledBack = info.rolledBack;
        }

        observed.set(path, file);
    }

    signal?.throwIfAborted();

    return {
        observed,
        blockedPaths,
        isBlocked,
        verifyRemoval: listing.verifyRemoval
    };
}
