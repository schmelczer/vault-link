import { v4 as uuid } from "uuid";
import equal from "fast-deep-equal";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import {
    applyFilePlan,
    finishFileMove,
    type PrepareContentWrite
} from "../file-operations/file-apply";
import {
    createEmptySyncState,
    type ClientStore,
    type DocumentId,
    type RelativePath,
    type RemoteDocMeta,
    type SyncState
} from "../persistence/store";
import type { SyncService } from "../services/sync-service";
import type { Logger } from "../tracing/logger";
import type { SyncHistory } from "../tracing/sync-history";
import { planDownload } from "./content";
import { scanLocal } from "./local-scan";
import {
    isDocExcluded,
    localFileManifestEntries,
    reconcileManifest,
    remoteDocMeta,
    remoteDocPaths
} from "./manifest";
import { uploadChanges } from "./upload";
import { validatePortablePaths } from "../utils/portable-path";

/**
 * Single unified sync pass:
 * 1. Conditional GET `/vault-snapshot` (`If-None-Match` -> `304` when unchanged)
 * 2. Local scan using persisted stat fingerprints
 * 3. Reconcile remote docs, plan downloads, and apply to disk
 * 4. Upload local document creates/edits/renames/deletes atomically
 */
export async function runSyncPass(
    store: ClientStore,
    service: SyncService,
    fs: FileSystemOperations,
    history: SyncHistory,
    logger: Logger,
    dirtyPaths: ReadonlySet<RelativePath>,
    isStopped: () => boolean,
    onScanned: (ignoredFiles: Set<RelativePath>) => void,
    onPathsChanged: () => void,
    onHistoryReset: () => void
): Promise<boolean> {
    await finishFileMove(fs, store, true);
    const current = store.state;
    const needsAuthors = Object.values(current.remoteDocs).some(
        (doc) => doc.userId === undefined
    );
    const snapshot = await service.getVaultSnapshot(
        current.pendingStateTag === undefined && !needsAuthors
            ? current.stateTag
            : undefined,
        current.pendingStateTag ?? current.stateTag
    );

    let baseState: Readonly<SyncState> = current;
    let initial = current.headEventId === undefined;
    let remoteDocs: Record<DocumentId, RemoteDocMeta> = current.remoteDocs;

    if (snapshot !== undefined) {
        remoteDocs = {};
        for (const doc of snapshot.documents) {
            remoteDocs[doc.documentId] = remoteDocMeta(doc);
        }

        validatePortablePaths(Object.values(remoteDocPaths(remoteDocs)));

        const isHistoryReset =
            snapshot.historyReset === true ||
            (current.headEventId !== undefined &&
                (current.stateTag === undefined ||
                    snapshot.headEventId < current.headEventId ||
                    (snapshot.headEventId === current.headEventId &&
                        snapshot.stateTag !== current.stateTag)));
        if (isHistoryReset) {
            logger.warn(
                "Server history changed (backup restored). Resetting sync metadata and reconciling against the latest snapshot."
            );
            onHistoryReset();
            baseState = createEmptySyncState(current.vaultKey);
            initial = true;
        }
    }

    const scan = await scanLocal(
        fs,
        store,
        baseState,
        dirtyPaths,
        initial ? remoteDocPaths(remoteDocs) : undefined
    );
    onScanned(scan.ignoredFiles);

    const isIgnored = (path: RelativePath): boolean =>
        store.isIgnored(path) || scan.isBlocked(path);
    // A remote deletion may race a local edit made from its parent. The
    // deleted identity stays deleted; publish the surviving local work anew.
    for (const [id, doc] of Object.entries(scan.state.docs)) {
        if (
            !remoteDocs[id] &&
            doc.basePath !== undefined &&
            doc.path !== undefined &&
            doc.observedHash !== undefined &&
            (doc.observedHash !== doc.baseContent?.hash ||
                doc.path !== doc.basePath) &&
            !isDocExcluded(doc, undefined, isIgnored, scan.ignoredFiles)
        ) {
            scan.state.docs[uuid()] = {
                path: doc.path,
                observedHash: doc.observedHash
            };
            Reflect.deleteProperty(scan.state.docs, id);
            if (scan.state.inFlight) {
                Reflect.deleteProperty(scan.state.inFlight, id);
            }
        }
    }

    const beforeEntries = localFileManifestEntries(scan.state);
    const next = reconcileManifest(
        scan.state,
        remoteDocs,
        isIgnored,
        scan.ignoredFiles
    );
    if (snapshot !== undefined) {
        next.headEventId = snapshot.headEventId;
        next.stateTag = snapshot.stateTag;
        delete next.pendingStateTag;
    }

    const writes = new Map<DocumentId, PrepareContentWrite>();
    for (const [id, doc] of Object.entries(next.docs)) {
        const { path } = doc;
        const remote = next.remoteDocs[id];
        const scanned = scan.state.docs[id];
        const currentPath =
            scanned?.observedHash === undefined ? undefined : scanned.path;
        if (
            path === undefined ||
            remote === undefined ||
            (currentPath !== undefined &&
                doc.baseContent?.version === remote.contentVersion) ||
            store.isOversized(remote.contentSize) ||
            isDocExcluded(doc, remote.path, isIgnored, scan.ignoredFiles)
        ) {
            continue;
        }

        const receipt = next.inFlight?.[id];
        writes.set(id, async (targetDoc) =>
            planDownload(
                service,
                fs,
                store,
                id,
                path,
                currentPath,
                targetDoc,
                remote,
                receipt,
                baseState !== current && current.docs[id]?.path === currentPath
                    ? current.docs[id]?.baseContent?.hash
                    : undefined
            )
        );
    }

    // Clear in-flight doc receipts superseded or completed in the latest snapshot.
    if (snapshot !== undefined && next.inFlight !== undefined) {
        for (const [id, receipt] of Object.entries(next.inFlight)) {
            const remoteDoc = next.remoteDocs[id];
            if (
                (receipt.path === null && remoteDoc === undefined) ||
                (remoteDoc !== undefined &&
                    remoteDoc.version > (receipt.parentVersion ?? 0))
            ) {
                Reflect.deleteProperty(next.inFlight, id);
            }
        }
    }

    if (initial || !equal(scan.state.docs, store.state.docs)) {
        await store.commitSync(scan.state);
    }

    const deferred = new Map<DocumentId, string>();
    const written = await applyFilePlan(
        fs,
        store,
        next,
        writes,
        onPathsChanged,
        deferred
    );

    history.recordManifestApplication(
        beforeEntries,
        localFileManifestEntries(store.state),
        written,
        "Remote change applied"
    );

    if (isStopped()) {
        return false;
    }

    const again = await uploadChanges(
        store,
        service,
        fs,
        history,
        scan.ignoredFiles,
        isStopped,
        new Set(deferred.keys()),
        isIgnored
    );
    if (deferred.size && !again) {
        throw new Error(
            `Insufficient storage for “${deferred.values().next().value}” (${deferred.size} deferred). Free space to retry.`
        );
    }

    return again;
}
