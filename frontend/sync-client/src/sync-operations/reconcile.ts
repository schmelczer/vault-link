import {
    type DocumentId,
    type RelativePath,
    type StateTag,
    documentEntries
} from "../domain";
import { SyncError } from "../errors/errors";
import { applyFilePlan } from "../file-operations/file-apply";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { recoverPathChanges, type PathRecovery } from "../file-operations/rename";
import { SyncJournal } from "../persistence/journal";
import type { ClientStore } from "../persistence/store";
import type { SyncService } from "../services/sync-service";
import {
    describeWrite,
    SyncStatus,
    type SyncDetails,
    type SyncHistory
} from "../tracing/sync-history";
import { resolvePath } from "./document-policy";
import { scanEdits, scanLocal } from "./local-scan";
import { planScan, type Manifest, type Scan } from "./manifest";
import { recoverUploads } from "./recovery";
import { readSnapshot, resetHistory, type RemoteSnapshot } from "./remote-snapshot";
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
    previousScan?: Scan;
    onScan: (scan: Scan) => void;
}

export async function reconcile(
    context: SyncContext,
    dirtyPaths: ReadonlySet<RelativePath>
): Promise<PassResult> {
    const { store, fs, service, signal } = context;
    const journal = new SyncJournal(store);
    const recovery = await recoverPathChanges(fs, journal, signal);
    const snapshot = await readSnapshot(service, store.state);

    // A 304 and a known set of in-place edits let us skip folder planning.
    if (snapshot.source === "cache" && dirtyPaths.size && context.previousScan && !context.verify) {
        const edits = await scanEdits(fs, store, journal, dirtyPaths, context.previousScan, signal);

        if (edits) {
            await journal.commit();
            return uploadChanges(context, journal, { edits });
        }
    }

    const manifest = await scanVault(context, journal, snapshot, recovery, dirtyPaths);
    const files = await applyRemoteChanges(context, journal, manifest);

    if (signal.aborted) {
        return "complete";
    }

    // The paths of every child have changed. Match them again before uploading.
    if (files.movedDirectories.size) {
        return "rescan";
    }

    for (const [id, move] of recovery.moves) {
        files.deferred.set(id, move.path);
    }

    const failure = files.failure ?? recovery.failure ??
        deferredFailure(manifest.blockedDownload, files.deferred);
    const result = await uploadChanges(context, journal, {
        blockedIds: [...manifest.blockedIds, ...files.deferred.keys()],
        retryIncoming: failure !== undefined
    });

    // Independent uploads may finish even if one download has to wait.
    if (result === "complete" && failure) {
        throw failure;
    }

    return result;
}

async function scanVault(
    context: SyncContext,
    journal: SyncJournal,
    snapshot: RemoteSnapshot,
    { moves }: PathRecovery,
    dirtyPaths: ReadonlySet<RelativePath>
): Promise<Manifest> {
    const { store, service, signal } = context;
    const { remoteDocs, stateTag, headEventId } = snapshot;
    const reset = snapshot.source === "restore";

    if (reset && moves.size) {
        throw new SyncError(
            "Free storage to finish pending file moves before resetting history.",
            {
                kind: "storage",
                action: "freeSpace",
                retry: "automatic",
                deferred: moves.size
            }
        );
    }

    if (reset) {
        context.onHistoryReset();
    }

    const pending = [...moves.values()];
    const protectedPaths = new Set(pending.flatMap((move) => [move.from, move.path]));
    const blockedPaths = await scanLocal(context.fs, journal, {
        dirtyPaths,
        protectedPaths,
        pendingMoves: new Set(pending.map((move) => move.requestId)),
        remoteDocs,
        historyReset: reset,
        verify: context.verify ?? false,
        signal
    });

    if (reset) {
        resetHistory(journal, remoteDocs);
    }

    const scan = planScan(journal.state, remoteDocs, store, blockedPaths, protectedPaths);
    const manifest = {
        ...scan,
        firstSync: store.state.headEventId === undefined,
        headEventId,
        stateTag,
        remoteDocs,
        blockedPaths
    };

    // A lost upload reply can change the base used to resolve a deletion.
    await recoverUploads(journal, manifest, service);

    for (const [id, doc] of documentEntries(journal.state.docs)) {
        if (!scan.blockedIds.has(id) && resolvePath(doc, remoteDocs[id]).kind === "fork") {
            journal.fork(id);
        }
    }

    signal.throwIfAborted();
    await journal.commit();
    context.onScan(scan);

    return manifest;
}

async function applyRemoteChanges(
    context: SyncContext,
    journal: SyncJournal,
    manifest: Manifest
): ReturnType<typeof applyFilePlan> {
    const changes = new Map<DocumentId, SyncDetails>();

    const record = (details: SyncDetails): void => {
        context.history.addHistoryEntry({
            status: SyncStatus.SUCCESS,
            origin: "remote",
            details
        });
    };

    const files = await applyFilePlan(context, journal, manifest, changes).finally(() => {
        // A pause can interrupt a batch after earlier operations committed.
        for (const details of changes.values()) {
            record(details);
        }
    });

    for (const [from, to] of files.movedDirectories) {
        record(describeWrite(from, to));
    }

    return files;
}

function deferredFailure(
    blocked: RelativePath | undefined,
    deferred: ReadonlyMap<DocumentId, RelativePath>
): SyncError | undefined {
    if (blocked !== undefined) {
        return new SyncError(
            `A protected local path blocks the incoming file “${blocked}”.`,
            {
                kind: "conflict",
                action: "reviewConflict",
                retry: "automatic",
                path: blocked
            }
        );
    }

    const path = deferred.values().next().value;
    if (path === undefined) {
        return undefined;
    }

    return new SyncError(
        `Insufficient storage for “${path}” (${deferred.size} deferred). Free space to retry.`,
        {
            kind: "storage",
            action: "freeSpace",
            retry: "automatic",
            path,
            deferred: deferred.size
        }
    );
}
