import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { applyFilePlan } from "../file-operations/file-apply";
import type { ClientStore } from "../persistence/store";
import {
    requireCheckpoint,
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

    const { changes, deferred } = await applyFilePlan(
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

    if (deferred.size && result === "complete") {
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
        journal.reset();
    }

    const initial = journal.state.headEventId === undefined;
    const ignoredFiles = await scanLocal(
        context.fs,
        journal,
        dirtyPaths,
        initial ? remoteDocs : undefined
    );

    context.signal.throwIfAborted();

    if (reset) {
        rememberDiscardedBranch(journal, store);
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

function rememberDiscardedBranch(
    journal: SyncJournal,
    store: ClientStore
): void {
    for (const [id, doc] of Object.entries(journal.state.docs)) {
        if (doc.observedHash === undefined) {
            continue;
        }

        const previousId = store.findDocumentId(doc.path);
        if (previousId === undefined) {
            continue;
        }

        const prior = store.state.docs[previousId];
        const operation = store.state.inFlight?.[previousId];

        // A restore may assign the reserved name to a different server ID.
        // A first download only owns the bytes if its receipt matches.
        if (prior && prior.observedHash === undefined && !prior.baseContent) {
            const published =
                operation?.kind === "write" &&
                operation.resultHash === doc.observedHash;
            journal.setDoc(id, {
                ...doc,
                basePath: doc.path,
                ...(previousId === id &&
                    published && { discardedBranchHash: doc.observedHash })
            });
            continue;
        }

        const digest = prior?.discardedBranchHash ?? prior?.baseContent?.hash;
        if (digest !== undefined && previousId === id) {
            journal.setDoc(id, {
                ...doc,
                discardedBranchHash: digest
            });
        }
    }
}

function preserveLocalEdits(
    journal: SyncJournal,
    { remoteDocs, excluded }: Manifest
): void {
    // A remote deletion may race a local edit made from its parent. The
    // deleted identity stays deleted; publish the surviving local work anew.
    for (const [id, doc] of Object.entries(journal.state.docs)) {
        if (
            !remoteDocs[id] &&
            doc.basePath !== undefined &&
            doc.observedHash !== undefined &&
            (doc.observedHash !== doc.baseContent?.hash ||
                doc.path !== doc.basePath) &&
            !excluded.has(id)
        ) {
            journal.fork(id);
        }
    }
}
