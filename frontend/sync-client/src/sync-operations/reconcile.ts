import {
    type DocumentId,
    type RelativePath,
    type StateTag,
    documentEntries,
    parseDocumentId
} from "../domain";
import { SyncError } from "../errors/errors";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { applyFilePlan } from "../file-operations/file-apply";
import type { ClientStore } from "../persistence/store";
import {
    observedFile,
    requireCheckpoint,
    sharedContentHash,
    type SyncSnapshot
} from "../persistence/state";
import { SyncJournal } from "../persistence/journal";
import type { VaultSnapshot } from "../services/http-response";
import type { SyncService } from "../services/sync-service";
import {
    describeWrite,
    SyncStatus,
    type SyncDetails,
    type SyncHistory
} from "../tracing/sync-history";
import { recoverPathChanges } from "../file-operations/rename";
import { recoverUploads } from "./recovery";
import { scanEdits, scanLocal } from "./local-scan";
import {
    documentExclusions,
    indexSnapshot,
    type Manifest,
    type ScanExclusions
} from "./manifest";
import type { TransferTracker } from "./transfer-progress";
import { uploadChanges } from "./upload";

export type PassResult =
    | "complete"
    | "rescan"
    | { conflict: RelativePath; stateTag: StateTag };

export interface SyncContext {
    fs: FileSystemOperations;
    store: ClientStore;
    service: SyncService;
    history: SyncHistory;
    transfers: TransferTracker;
    signal: AbortSignal;
    mergeableFileExtensions: string[];
    onHistoryReset: () => void;
    verify?: boolean;
    previousScan?: ScanExclusions;
    onScan: (exclusions: ScanExclusions) => void;
}

export async function reconcile(
    context: SyncContext,
    dirtyPaths: ReadonlySet<RelativePath>
): Promise<PassResult> {
    const { store, fs, history, signal } = context;
    const journal = new SyncJournal(store);

    const recovering = await recoverPathChanges(fs, journal, signal);
    const manifest = await scanVault(context, journal, dirtyPaths, recovering);

    if ("edits" in manifest) {
        return uploadChanges(
            context,
            journal,
            new Set(),
            new Map(),
            manifest.edits
        );
    }

    // A pause can interrupt a batch after earlier operations committed.
    const changes = new Map<DocumentId, SyncDetails>();
    const { deferred, ignoredConflict, movedDirectories, failure } =
        await applyFilePlan(context, journal, manifest, changes).finally(() => {
            for (const details of changes.values()) {
                history.addHistoryEntry({
                    status: SyncStatus.SUCCESS,
                    origin: "remote",
                    details
                });
            }
        });

    for (const [from, to] of movedDirectories) {
        history.addHistoryEntry({
            status: SyncStatus.SUCCESS,
            origin: "remote",
            details: describeWrite(from, to)
        });
    }

    if (signal.aborted) {
        return "complete";
    }

    for (const [id, op] of recovering) {
        deferred.set(id, op.path);
    }

    const result = await uploadChanges(
        context,
        journal,
        manifest.excluded,
        deferred
    );

    if (result !== "complete") {
        return result;
    }

    if (failure) {
        throw failure;
    }

    const blockedPath = manifest.blockedDownloads?.[0];
    if (blockedPath !== undefined) {
        throw new SyncError(
            `A protected local path blocks the incoming file “${blockedPath}”.`,
            {
                kind: "conflict",
                action: "reviewConflict",
                retry: "automatic",
                path: blockedPath
            }
        );
    }

    if (ignoredConflict !== undefined) {
        throw new SyncError(
            `Ignore rules block the conflict name for “${ignoredConflict}”. Free the original path or adjust the rules to retry.`,
            {
                kind: "conflict",
                action: "adjustIgnoreRules",
                retry: "automatic",
                path: ignoredConflict
            }
        );
    }

    const firstDeferred = deferred.values().next();

    if (firstDeferred.done !== true) {
        throw new SyncError(
            `Insufficient storage for “${firstDeferred.value}” (${deferred.size} deferred). Free space to retry.`,
            {
                kind: "storage",
                action: "freeSpace",
                retry: "automatic",
                path: firstDeferred.value,
                deferred: deferred.size
            }
        );
    }

    // Files may have appeared inside the directory after the last scan.
    return movedDirectories.size ? "rescan" : result;
}

export function historyChanged(
    current: SyncSnapshot,
    snapshot: VaultSnapshot
): boolean {
    return (
        snapshot.historyReset === true ||
        (current.headEventId !== undefined &&
            (snapshot.headEventId < current.headEventId ||
                (snapshot.headEventId === current.headEventId &&
                    snapshot.stateTag !== current.stateTag)))
    );
}

// Resolve interrupted operations against both sides before choosing paths.
async function scanVault(
    context: SyncContext,
    journal: SyncJournal,
    dirtyPaths: ReadonlySet<RelativePath>,
    recovering: Awaited<ReturnType<typeof recoverPathChanges>>
): Promise<Manifest | { edits: ReadonlySet<DocumentId> }> {
    const { store, service } = context;
    const current = store.state;
    const { pendingStateTag, inFlight } = current;
    const cached =
        current.headEventId !== undefined &&
        pendingStateTag === undefined &&
        inFlight === undefined
            ? current
            : undefined;

    const snapshot = await service.getVaultSnapshot(
        cached?.stateTag,
        pendingStateTag ?? current.stateTag
    );
    const checkpoint = requireCheckpoint(snapshot ?? cached);

    // A 304 confirms that no new remote paths need to be applied. Polls,
    // manual checks and recovery still enumerate the whole namespace.
    if (
        !snapshot &&
        cached &&
        dirtyPaths.size &&
        context.previousScan &&
        context.verify !== true &&
        !recovering.size
    ) {
        const edits = await scanEdits(
            context.fs,
            store,
            journal,
            dirtyPaths,
            context.previousScan,
            context.signal
        );

        if (edits) {
            await journal.commit();
            return { edits };
        }
    }

    const remoteDocs = snapshot ? indexSnapshot(snapshot) : current.remoteDocs;
    const reset = snapshot !== undefined && historyChanged(current, snapshot);

    if (reset && recovering.size) {
        throw new SyncError(
            "Free storage to finish pending file moves before resetting history.",
            {
                kind: "storage",
                action: "freeSpace",
                retry: "automatic",
                deferred: recovering.size
            }
        );
    }

    if (reset) {
        context.onHistoryReset();
    }

    const moves = [...recovering.values()];
    const protectedPaths = new Set(moves.flatMap((op) => [op.from, op.path]));
    const ignoredFiles = await scanLocal(context.fs, journal, {
        dirtyPaths,
        ...(moves.length > 0 && {
            protectedPaths,
            pendingMoves: new Set(moves.map((op) => op.requestId))
        }),
        remoteDocs,
        historyReset: reset,
        verify: context.verify ?? false,
        signal: context.signal
    });

    if (reset) {
        resetHistory(journal, remoteDocs);
    }

    const exclusions = documentExclusions(
        journal.state,
        remoteDocs,
        store.files,
        ignoredFiles,
        protectedPaths
    );

    context.onScan(exclusions);

    const manifest = {
        ...checkpoint,
        remoteDocs,
        ignoredFiles,
        displaced: exclusions.displaced,
        ...(exclusions.blockedDownloads !== undefined && {
            blockedDownloads: exclusions.blockedDownloads
        }),
        excluded: exclusions.documents
    };

    await recoverUploads(journal, manifest, service);
    preserveLocalEdits(journal, manifest);

    context.signal.throwIfAborted();

    await journal.commit();

    return manifest;
}

// Match files and verify interrupted writes against the old identities first.
// Only server versions and receipts belong to the discarded history.
function resetHistory(
    journal: SyncJournal,
    remoteDocs: SyncSnapshot["remoteDocs"]
): void {
    const previous = journal.state;
    journal.reset();

    for (const [id, doc] of documentEntries(previous.docs)) {
        if (doc.path === undefined) {
            continue;
        }

        const file =
            doc.observedHash === undefined
                ? { path: doc.path }
                : observedFile(doc.path, doc.observedHash, doc);

        if (!remoteDocs[id]) {
            // A different document may now own this name. Keep surviving
            // local files separate and never reuse a deleted server ID.
            if (doc.observedHash !== undefined) {
                journal.setDoc(parseDocumentId(crypto.randomUUID()), file);
            }

            continue;
        }

        const digest = sharedContentHash(doc);
        const pending = previous.inFlight?.[id];

        // An excluded file may still be awaiting its first scan after a crash.
        const writeHash =
            pending?.kind === "write" &&
            pending.resultHash === pending.base.hash
                ? pending.resultHash
                : doc.discardedWriteHash;

        // The last shared name distinguishes an offline rename from a remote
        // move. A first download may only have reserved its destination.
        const basePath =
            doc.basePath ??
            (doc.observedHash === undefined ? doc.path : undefined);

        journal.setDoc(id, {
            ...file,
            ...(basePath !== undefined && { basePath }),
            ...(digest !== undefined && { discardedBranchHash: digest }),
            ...(writeHash !== undefined && { discardedWriteHash: writeHash })
        });
    }
}

function preserveLocalEdits(
    journal: SyncJournal,
    { remoteDocs, excluded }: Manifest
): void {
    // A remote deletion may race a local edit made from its parent.
    // Publish surviving local work under a fresh identity.
    for (const [id, doc] of documentEntries(journal.state.docs)) {
        if (
            !remoteDocs[id] &&
            doc.basePath !== undefined &&
            doc.observedHash !== undefined &&
            (doc.observedHash !== sharedContentHash(doc) ||
                doc.path !== doc.basePath) &&
            !excluded.has(id)
        ) {
            journal.fork(id);
        }
    }
}
