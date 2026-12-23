import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { applyFilePlan } from "../file-operations/file-apply";
import type { ClientStore } from "../persistence/store";
import type {
    DocumentId,
    RelativePath,
    SyncSnapshot
} from "../persistence/state";
import { SyncJournal } from "../persistence/journal";
import type { VaultSnapshot } from "../services/types/VaultSnapshot";
import type { SyncService } from "../services/sync-service";
import { SyncStatus, type SyncHistory } from "../tracing/sync-history";
import { recoverFileMoves } from "../file-operations/rename";
import { recoverUploads } from "./recovery";
import { scanLocal } from "./local-scan";
import {
    documentExclusions,
    reconcileManifest,
    remoteDocMeta,
    type Manifest
} from "./manifest";
import { uploadChanges } from "./upload";
import { validatePortablePaths } from "../utils/portable-path";

export type PassResult = "complete" | "rescan";

export interface SyncContext {
    fs: FileSystemOperations;
    store: ClientStore;
    service: SyncService;
    history: SyncHistory;
    signal: AbortSignal;
    mergeableFileExtensions: string[];
    onHistoryReset: () => void;
    onScan: (ignoredFiles: ReadonlySet<RelativePath>) => void;
}

export async function reconcile(
    context: SyncContext,
    dirtyPaths: ReadonlySet<RelativePath>
): Promise<PassResult> {
    const { store, fs, history, signal } = context;
    const journal = new SyncJournal(store);

    await recoverFileMoves(fs, journal);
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

    const excluded = deferred.size
        ? new Set([...manifest.excluded, ...deferred.keys()])
        : manifest.excluded;
    const result = await uploadChanges(context, journal, excluded);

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
    const { pendingStateTag, stateTag, inFlight } = current;
    const refresh = pendingStateTag !== undefined || inFlight !== undefined;
    const snapshot = await service.getVaultSnapshot(
        refresh ? undefined : stateTag,
        pendingStateTag ?? stateTag
    );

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
    context.onScan(ignoredFiles);

    if (reset) {
        rememberDiscardedBranch(journal, current);
    }

    const excluded = documentExclusions(
        journal.state,
        remoteDocs,
        store.files,
        ignoredFiles
    );

    if (snapshot) {
        await recoverUploads(
            journal,
            remoteDocs,
            snapshot.stateTag,
            service,
            excluded
        );
    }

    preserveLocalEdits(journal, remoteDocs, excluded);
    await journal.commit();

    return {
        paths: reconcileManifest(
            journal.state,
            remoteDocs,
            excluded,
            ignoredFiles
        ),
        remoteDocs,
        stateTag: snapshot?.stateTag ?? stateTag,
        headEventId: snapshot?.headEventId ?? current.headEventId,
        ignoredFiles,
        excluded
    };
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
    current: SyncSnapshot
): void {
    for (const [id, doc] of Object.entries(journal.state.docs)) {
        const prior = current.docs[id];
        const digest = prior?.discardedBranchHash ?? prior?.baseContent?.hash;

        if (digest !== undefined && prior?.path === doc.path) {
            journal.setDoc(id, {
                ...doc,
                discardedBranchHash: digest
            });
        }
    }
}

function preserveLocalEdits(
    journal: SyncJournal,
    remoteDocs: SyncSnapshot["remoteDocs"],
    excluded: ReadonlySet<DocumentId>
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
            journal.fork(id, doc.path, doc.observedHash);
        }
    }
}
