import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { applyFilePlan } from "../file-operations/file-apply";
import type { ClientStore } from "../persistence/store";
import {
    createEmptySyncState,
    type DocumentId,
    type RelativePath,
    type RemoteDocMeta,
    type SyncSnapshot
} from "../persistence/state";
import type { SyncService } from "../services/sync-service";
import type { Logger } from "../tracing/logger";
import { SyncStatus, type SyncHistory } from "../tracing/sync-history";
import { recoverFileMoves } from "../file-operations/rename";
import { recoverUploads } from "./recovery";
import { scanLocal } from "./local-scan";
import {
    documentExclusions,
    reconcileManifest,
    remoteDocMeta
} from "./manifest";
import { uploadChanges } from "./upload";
import { validatePortablePaths } from "../utils/portable-path";

export type PassResult = "complete" | "rescan";

export interface SyncContext {
    fs: FileSystemOperations;
    store: ClientStore;
    service: SyncService;
    history: SyncHistory;
    logger: Logger;
    onHistoryReset: () => void;
    onScan: (ignoredFiles: ReadonlySet<RelativePath>) => void;
}

export async function reconcile(
    {
        fs,
        store,
        service,
        history,
        logger,
        onHistoryReset,
        onScan
    }: SyncContext,
    dirtyPaths: ReadonlySet<RelativePath>,
    mergeableFileExtensions: string[],
    signal: AbortSignal
): Promise<PassResult> {
    await recoverFileMoves(fs, store);

    const current = store.state;
    const needsRefresh =
        current.pendingStateTag !== undefined || current.inFlight !== undefined;

    const snapshot = await service.getVaultSnapshot(
        needsRefresh ? undefined : current.stateTag,
        current.pendingStateTag ?? current.stateTag
    );

    let baseState: SyncSnapshot = current;
    let remoteDocs: Record<DocumentId, RemoteDocMeta> = current.remoteDocs;

    if (snapshot !== undefined) {
        remoteDocs = {};

        for (const doc of snapshot.documents) {
            remoteDocs[doc.documentId] = remoteDocMeta(doc);
        }

        validatePortablePaths(Object.values(remoteDocs).map((doc) => doc.path));

        const isHistoryReset =
            snapshot.historyReset === true ||
            (current.headEventId !== undefined &&
                (snapshot.headEventId < current.headEventId ||
                    (snapshot.headEventId === current.headEventId &&
                        snapshot.stateTag !== current.stateTag)));

        if (isHistoryReset) {
            logger.warn(
                "Server history changed (backup restored). Resetting sync metadata and reconciling against the latest snapshot."
            );
            onHistoryReset();
            baseState = createEmptySyncState(current.vaultKey);
        }
    }

    const { changes: observations, ignoredFiles } = await scanLocal(
        fs,
        store.files,
        baseState,
        dirtyPaths,
        baseState.headEventId === undefined ? remoteDocs : undefined
    );

    signal.throwIfAborted();

    onScan(ignoredFiles);

    if (baseState !== current) {
        for (const [id, doc] of Object.entries(observations.state.docs)) {
            const prior = current.docs[id];
            const digest =
                prior?.discardedBranchHash ?? prior?.baseContent?.hash;

            if (digest !== undefined && prior?.path === doc.path) {
                observations.setDoc(id, {
                    ...doc,
                    discardedBranchHash: digest
                });
            }
        }
    }

    const excluded = documentExclusions(
        observations.state,
        remoteDocs,
        store.files,
        ignoredFiles
    );

    if (snapshot) {
        await recoverUploads(
            observations,
            remoteDocs,
            snapshot.stateTag,
            service,
            excluded
        );
    }

    // A remote deletion may race a local edit made from its parent. The
    // deleted identity stays deleted; publish the surviving local work anew.
    for (const [id, doc] of Object.entries(observations.state.docs)) {
        if (
            !remoteDocs[id] &&
            doc.basePath !== undefined &&
            doc.observedHash !== undefined &&
            (doc.observedHash !== doc.baseContent?.hash ||
                doc.path !== doc.basePath) &&
            !excluded.has(id)
        ) {
            observations.fork(id, doc.path, doc.observedHash);
        }
    }

    await store.commitSync(observations);

    const { changes, deferred } = await applyFilePlan({
        fs,
        store,
        service,
        paths: reconcileManifest(
            store.state,
            remoteDocs,
            excluded,
            ignoredFiles
        ),
        remoteDocs,
        stateTag: snapshot?.stateTag ?? current.stateTag,
        headEventId: snapshot?.headEventId ?? current.headEventId,
        ignoredFiles,
        excluded,
        mergeableFileExtensions
    });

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

    for (const id of deferred.keys()) {
        excluded.add(id);
    }

    const result = await uploadChanges(
        store,
        service,
        fs,
        history,
        excluded,
        signal
    );

    if (deferred.size && result === "complete") {
        throw new Error(
            `Insufficient storage for “${deferred.values().next().value}” (${deferred.size} deferred). Free space to retry.`
        );
    }

    return result;
}
