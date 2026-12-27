import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { applyFilePlan } from "../file-operations/file-apply";
import type { ClientStore } from "../persistence/store";
import {
    observedFile,
    requireCheckpoint,
    sharedContentHash,
    type RelativePath,
    type SyncSnapshot
} from "../persistence/state";
import { SyncJournal } from "../persistence/journal";
import type { VaultSnapshot } from "../services/types/VaultSnapshot";
import type { SyncService } from "../services/sync-service";
import { SyncStatus, type SyncHistory } from "../tracing/sync-history";
import { recoverPathChanges } from "../file-operations/rename";
import { recoverUploads } from "./recovery";
import { scanLocal } from "./local-scan";
import {
    documentExclusions,
    remoteDocMeta,
    type Manifest,
    type ScanExclusions
} from "./manifest";
import { uploadChanges } from "./upload";
import { validatePortablePaths } from "../utils/portable-path";

export type PassResult =
    | "complete"
    | "rescan"
    | { conflict: RelativePath; stateTag: string };

export interface SyncContext {
    fs: FileSystemOperations;
    store: ClientStore;
    service: SyncService;
    history: SyncHistory;
    signal: AbortSignal;
    mergeableFileExtensions: string[];
    onHistoryReset: () => void;
    onScan: (exclusions: ScanExclusions) => void;
}

export async function reconcile(
    context: SyncContext,
    dirtyPaths: ReadonlySet<RelativePath>
): Promise<PassResult> {
    const { store, fs, history, signal } = context;
    const journal = new SyncJournal(store);

    await recoverPathChanges(fs, journal);
    const manifest = await scanVault(context, journal, dirtyPaths);

    const { changes, deferred, ignoredConflict } = await applyFilePlan(
        context,
        journal,
        manifest
    );

    for (const details of changes.values()) {
        history.addHistoryEntry({
            status: SyncStatus.SUCCESS,
            message: "Remote change applied",
            details
        });
    }

    if (signal.aborted) {
        return "complete";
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

    if (ignoredConflict !== undefined) {
        throw new Error(
            `Ignore rules block the conflict name for “${ignoredConflict}”. Free the original path or adjust the rules to retry.`
        );
    }

    if (deferred.size) {
        throw new Error(
            `Insufficient storage for “${deferred.values().next().value}” (${deferred.size} deferred). Free space to retry.`
        );
    }

    return result;
}

// Resolve interrupted operations against both sides before choosing paths.
async function scanVault(
    context: SyncContext,
    journal: SyncJournal,
    dirtyPaths: ReadonlySet<RelativePath>
): Promise<Manifest> {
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
    const remoteDocs = snapshot ? indexSnapshot(snapshot) : current.remoteDocs;
    const reset = snapshot !== undefined && historyChanged(current, snapshot);

    if (reset) {
        context.onHistoryReset();
    }

    const ignoredFiles = await scanLocal(
        context.fs,
        journal,
        dirtyPaths,
        remoteDocs,
        reset
    );

    context.signal.throwIfAborted();

    if (reset) {
        resetHistory(journal, remoteDocs);
    }

    const exclusions = documentExclusions(
        journal.state,
        remoteDocs,
        store.files,
        ignoredFiles
    );

    context.onScan(exclusions);

    const manifest = {
        ...checkpoint,
        remoteDocs,
        ignoredFiles,
        excluded: exclusions.documents
    };

    await recoverUploads(journal, manifest, service);
    preserveLocalEdits(journal, manifest);

    await journal.commit();

    return manifest;
}

function indexSnapshot(snapshot: VaultSnapshot): SyncSnapshot["remoteDocs"] {
    const remoteDocs = Object.fromEntries(
        snapshot.documents.map((doc) => [doc.documentId, remoteDocMeta(doc)])
    );

    validatePortablePaths(Object.values(remoteDocs).map((doc) => doc.path));

    return remoteDocs;
}

function historyChanged(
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

// Match files and verify interrupted writes against the old identities first.
// Only server versions and receipts belong to the discarded history.
function resetHistory(
    journal: SyncJournal,
    remoteDocs: SyncSnapshot["remoteDocs"]
): void {
    const previous = journal.state;
    journal.reset();

    for (const [id, doc] of Object.entries(previous.docs)) {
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
                journal.setDoc(crypto.randomUUID(), file);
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
    for (const [id, doc] of Object.entries(journal.state.docs)) {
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
