import type { DocumentId, RelativePath, StateTag } from "../domain";
import { SyncError } from "../errors/errors";
import { applyFilePlan } from "../file-operations/file-apply";
import {
    recoverPathChanges,
    type PathRecovery
} from "../file-operations/rename";
import { SyncJournal } from "../persistence/journal";
import type { ClientStore } from "../persistence/store";
import type { SyncService } from "../services/sync-service";
import {
    describeWrite,
    SyncStatus,
    type SyncDetails,
    type SyncHistory
} from "../tracing/sync-history";
import type { DownloadContext } from "./content";
import { scanEdits, scanLocal } from "./local-scan";
import { planScan, type Manifest, type Scan } from "./manifest";
import { recoverUploads } from "./recovery";
import {
    readSnapshot,
    resetHistory,
    type RemoteSnapshot
} from "./remote-snapshot";
import { uploadChanges } from "./upload";

export type PassResult =
    | "complete"
    | "rescan"
    | { conflict: RelativePath; stateTag: StateTag };

export interface SyncContext extends DownloadContext {
    store: ClientStore;
    service: SyncService;
    history: SyncHistory;
    onHistoryReset: () => void;
    verify: boolean;
    previousScan?: Scan;
    onScan: (scan: Scan) => void;
}

export async function reconcile(
    context: SyncContext,
    dirtyPaths: ReadonlySet<RelativePath>
): Promise<PassResult> {
    const { store, fs, service, signal } = context;
    const journal = new SyncJournal(store);
    const recovery = await recoverPathChanges(
        fs,
        journal,
        signal,
        context.deferred
    );
    const snapshot = await readSnapshot(service, store.state);

    // A 304 and a known set of in-place edits let us skip folder planning.
    if (snapshot.source === "cache") {
        const edits = await scanEdits(context, journal, dirtyPaths);
        if (edits) {
            await journal.commit();
            return uploadChanges(context, journal, edits);
        }
    }

    const manifest = await scanVault(
        context,
        journal,
        snapshot,
        recovery,
        dirtyPaths
    );
    if (!manifest) {
        return "rescan";
    }

    const files = await applyRemoteChanges(context, journal, manifest);

    if (signal.aborted) {
        return "complete";
    }

    // The paths of every child have changed. Match them again before uploading.
    if (files.movedDirectories.size) {
        return "rescan";
    }

    return uploadChanges(context, journal);
}

async function scanVault(
    context: SyncContext,
    journal: SyncJournal,
    snapshot: RemoteSnapshot,
    { protectedPaths, pendingMoves }: PathRecovery,
    dirtyPaths: ReadonlySet<RelativePath>
): Promise<Manifest | undefined> {
    const { store, service, signal } = context;
    const { remoteDocs, stateTag, headEventId } = snapshot;
    const reset = snapshot.source === "restore";

    if (reset && pendingMoves.size) {
        throw new SyncError(
            "Free storage to finish pending file moves before resetting history.",
            {
                kind: "storage",
                action: "freeSpace",
                retry: "automatic",
                deferred: pendingMoves.size
            }
        );
    }

    if (reset) {
        context.onHistoryReset();
    }

    const blockedPaths = await scanLocal(context.fs, journal, {
        dirtyPaths,
        protectedPaths,
        pendingMoves,
        remoteDocs,
        historyReset: reset,
        verify: context.verify,
        signal
    });

    if (reset) {
        resetHistory(journal, remoteDocs);
    }

    const scan = planScan(
        journal.state,
        remoteDocs,
        store,
        blockedPaths,
        protectedPaths
    );
    const manifest = {
        ...scan,
        firstSync: store.state.headEventId === undefined,
        headEventId,
        stateTag,
        remoteDocs,
        blockedPaths
    };

    // A lost upload reply can change the base used to resolve a deletion.
    if ((await recoverUploads(journal, manifest, service)) === "rescan") {
        return undefined;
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

    const files = await applyFilePlan(
        context,
        journal,
        manifest,
        changes
    ).finally(() => {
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
