import { v4 as uuid } from "uuid";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import type {
    ClientStore,
    DocumentId,
    InFlightDoc,
    RelativePath,
    RemoteDocMeta,
    SyncState,
    VaultUpdateId
} from "../persistence/store";
import type { SyncService } from "../services/sync-service";
import type { PushContent } from "../services/types/PushContent";
import {
    LocalChangesDuringReconciliation,
    PermanentSyncError
} from "../errors/errors";
import {
    SyncStatus,
    SyncType,
    type SyncHistory
} from "../tracing/sync-history";
import {
    isBinary,
    isFileTypeMergeable,
    toHashedSnapshot
} from "../utils/content-utils";
import { allocatePortablePath, pathsConflict } from "../utils/portable-path";
import { createUploadPayload, fetchMergeBase } from "./content";
import { isDocExcluded, remoteDocPaths } from "./manifest";

interface PendingDocUpload {
    id: DocumentId;
    targetPath: RelativePath;
    needsContent: boolean;
}

/**
 * Strictly read-only on disk: uploads local document deletes, creates, edits,
 * and renames atomically via `PUT /documents/{id}` (breaking rename cycles by
 * parking one document on the server). Returns `true` if another sync pass is needed.
 */
export async function uploadChanges(
    store: ClientStore,
    service: Pick<
        SyncService,
        "getConfig" | "getDocumentVersionContent" | "putDocument"
    >,
    fs: Pick<FileSystemOperations, "read">,
    history: SyncHistory,
    ignoredFiles: ReadonlySet<RelativePath>,
    isStopped: () => boolean
): Promise<boolean> {
    const isIgnored = (path: RelativePath): boolean => store.isIgnored(path);
    const maxDiffBaseSize = store.settings.diffCacheSizeMB * 1024 * 1024;
    const next = store.cloneSync();
    let uncommittedProgress = false;

    const flushIfStopped = async (): Promise<boolean> => {
        if (!isStopped()) {
            return false;
        }

        if (uncommittedProgress) {
            await store.commitSync(next);
        }

        return true;
    };

    const advanceHead = (version: VaultUpdateId, stateTag: string): boolean => {
        if (
            next.headEventId !== undefined &&
            version === next.headEventId + 1
        ) {
            next.headEventId = version;
            next.stateTag = stateTag;
            uncommittedProgress = true;
            return true;
        }

        if (next.headEventId !== undefined && version > next.headEventId) {
            // Another document changed before this acknowledgement. On the next
            // pass validate its history and fetch the complete vault snapshot.
            next.pendingStateTag = stateTag;
        }
        return false;
    };

    // Classify all local document mutations against the latest remote state.
    const deletes: { id: DocumentId; remotePath: RelativePath }[] = [];
    const pending = new Map<DocumentId, PendingDocUpload>();

    for (const id of new Set([
        ...Object.keys(next.docs),
        ...Object.keys(next.remoteDocs)
    ])) {
        const doc = next.docs[id];
        const remote = next.remoteDocs[id];
        if (isDocExcluded(doc, remote?.path, isIgnored, ignoredFiles)) {
            continue;
        }

        if (remote !== undefined && store.isOversized(remote.contentSize)) {
            continue;
        }

        if (doc?.path === undefined) {
            if (remote !== undefined) {
                deletes.push({ id, remotePath: remote.path });
            }

            continue;
        }

        const needsContent =
            doc.observedHash !== undefined &&
            (remote === undefined ||
                doc.observedHash !== doc.baseContent?.hash);
        const needsRename = remote !== undefined && doc.path !== remote.path;
        if (needsContent || needsRename) {
            pending.set(id, { id, targetPath: doc.path, needsContent });
        }
    }

    // 1. Upload deletes first so freed paths are available for creates/renames.
    for (const { id, remotePath } of deletes) {
        if (await flushIfStopped()) {
            return false;
        }

        const doc = next.docs[id];
        const remote = next.remoteDocs[id];
        if (remote === undefined) {
            continue;
        }

        const parentVersionId = doc?.baseVersion ?? remote.version;
        const { requestId, baseStateTag, changed } = reuseOrCreateDocRequest(
            next,
            id,
            {
                parentVersion: parentVersionId,
                path: null
            }
        );
        if (changed || uncommittedProgress) {
            await store.commitSync(next);
            uncommittedProgress = false;
        }

        const reply = await sendWithErrorHistory(
            history,
            remotePath,
            async () =>
                service.putDocument(id, {
                    requestId,
                    baseStateTag,
                    parentVersionId,
                    path: null
                })
        );

        clearInFlightDoc(next, id);
        if (reply.type === "Conflict") {
            await store.commitSync(next);
            return true;
        }

        if (reply.type !== "Deleted") {
            throw new PermanentSyncError(
                `Unexpected response type for delete: ${reply.type}`
            );
        }

        Reflect.deleteProperty(next.remoteDocs, id);
        if (doc) {
            delete doc.basePath;
            delete doc.baseVersion;
            delete doc.baseContent;
        }

        history.addHistoryEntry({
            status: SyncStatus.SUCCESS,
            message: "Document deleted",
            details: { type: SyncType.DELETE, relativePath: remotePath }
        });

        if (!advanceHead(reply.vaultUpdateId, reply.stateTag)) {
            await store.commitSync(next);
            return true;
        }
    }

    // 2. Upload creates, edits, and renames in topological order (parking cycles).
    while (pending.size > 0) {
        if (await flushIfStopped()) {
            return false;
        }

        let ready: PendingDocUpload | undefined = undefined;
        for (const op of pending.values()) {
            let blocked = false;
            for (const other of pending.values()) {
                if (other.id === op.id) {
                    continue;
                }

                const otherRemotePath = next.remoteDocs[other.id]?.path;
                if (
                    otherRemotePath !== undefined &&
                    pathsConflict(op.targetPath, otherRemotePath)
                ) {
                    blocked = true;
                    break;
                }
            }

            if (!blocked) {
                ready = op;
                break;
            }
        }

        if (ready === undefined) {
            // Break a remote rename cycle (e.g. a.md <-> b.md) by parking one document.
            const park = [...pending.values()].find(
                (op) => next.remoteDocs[op.id] !== undefined
            );
            if (!park) {
                break;
            }

            const occupied = Object.values(remoteDocPaths(next.remoteDocs));
            const tempPath = allocatePortablePath(
                park.targetPath,
                park.id,
                occupied
            );
            const parkRemote = next.remoteDocs[park.id];
            const parkDoc = next.docs[park.id];
            if (!parkRemote || !parkDoc) {
                break;
            }

            const parentVersionId = parkDoc.baseVersion ?? parkRemote.version;
            const reply = await sendWithErrorHistory(
                history,
                park.targetPath,
                async () =>
                    service.putDocument(park.id, {
                        requestId: uuid(),
                        baseStateTag: requireStateTag(next),
                        parentVersionId,
                        path: tempPath
                    })
            );
            if (reply.type !== "Accepted") {
                if (uncommittedProgress) {
                    await store.commitSync(next);
                }

                return true;
            }

            applyAcceptedDocument(next, park.id, reply.document);
            if (!advanceHead(reply.document.version, reply.stateTag)) {
                await store.commitSync(next);
                return true;
            }

            continue;
        }

        pending.delete(ready.id);
        const { id, targetPath, needsContent } = ready;
        const doc = next.docs[id];
        if (doc?.path === undefined) {
            continue;
        }

        const remote = next.remoteDocs[id];
        const parentVersionId =
            remote === undefined ? null : (doc.baseVersion ?? remote.version);
        let contentHash: string | undefined;
        let payload: PushContent | undefined;

        if (needsContent) {
            const raw = await fs.read(targetPath);
            if (!raw) {
                throw new LocalChangesDuringReconciliation(targetPath);
            }

            const snapshot = await toHashedSnapshot(raw);
            if (snapshot.hash !== doc.observedHash) {
                throw new LocalChangesDuringReconciliation(targetPath);
            }

            if (store.isOversized(snapshot.content.length)) {
                continue;
            }

            contentHash = snapshot.hash;
            const receipt = next.inFlight?.[id];
            const retryingSnapshot =
                receipt?.payloadType === "Snapshot" &&
                receipt.parentVersion === parentVersionId &&
                receipt.path === targetPath &&
                receipt.hash === contentHash;
            let base: Uint8Array | undefined;
            if (
                !retryingSnapshot &&
                remote !== undefined &&
                remote.contentSize <= maxDiffBaseSize &&
                doc.baseContent !== undefined &&
                doc.baseContent.version === remote.contentVersion &&
                !isBinary(snapshot.content) &&
                isFileTypeMergeable(
                    targetPath,
                    (await service.getConfig()).mergeableFileExtensions
                )
            ) {
                const fetched = await fetchMergeBase(
                    service,
                    id,
                    doc.baseContent.version
                );
                if (
                    fetched?.hash === doc.baseContent.hash &&
                    fetched.content.length <= maxDiffBaseSize
                ) {
                    base = fetched.content;
                }
            }

            payload = createUploadPayload(snapshot.content, base);
        }

        const { requestId, baseStateTag, changed } = reuseOrCreateDocRequest(
            next,
            id,
            {
                parentVersion: parentVersionId,
                path: targetPath,
                ...(contentHash !== undefined && { hash: contentHash }),
                ...(payload && { payloadType: payload.type })
            }
        );
        if (changed || uncommittedProgress) {
            await store.commitSync(next);
            uncommittedProgress = false;
        }

        const reply = await sendWithErrorHistory(
            history,
            targetPath,
            async () =>
                service.putDocument(id, {
                    requestId,
                    baseStateTag,
                    parentVersionId,
                    path: targetPath,
                    ...(payload === undefined ? {} : { content: payload })
                })
        );

        clearInFlightDoc(next, id);
        if (reply.type === "Conflict") {
            await store.commitSync(next);
            return true;
        }

        if (reply.type !== "Accepted") {
            throw new PermanentSyncError(
                `Unexpected response type for document update: ${reply.type}`
            );
        }

        const previousPath = remote?.path;
        applyAcceptedDocument(next, id, reply.document, contentHash);

        history.addHistoryEntry({
            status: SyncStatus.SUCCESS,
            message: "Document committed",
            details:
                previousPath === undefined
                    ? { type: SyncType.CREATE, relativePath: targetPath }
                    : previousPath !== targetPath
                      ? {
                            type: SyncType.MOVE,
                            relativePath: targetPath,
                            movedFrom: previousPath
                        }
                      : { type: SyncType.UPDATE, relativePath: targetPath },
            author: reply.document.userId,
            timestamp: new Date(reply.document.updatedDate)
        });

        if (!advanceHead(reply.document.version, reply.stateTag)) {
            await store.commitSync(next);
            return true;
        }
    }

    if (next.inFlight !== undefined && Object.keys(next.inFlight).length > 0) {
        delete next.inFlight;
        uncommittedProgress = true;
    }

    if (uncommittedProgress) {
        await store.commitSync(next);
    }

    return false;
}

function requireStateTag(state: SyncState): string {
    if (state.stateTag === undefined) {
        throw new PermanentSyncError("Missing vault snapshot checkpoint");
    }
    return state.stateTag;
}

function reuseOrCreateDocRequest(
    state: SyncState,
    id: DocumentId,
    spec: Omit<InFlightDoc, "requestId" | "baseStateTag">
): { requestId: string; baseStateTag: string; changed: boolean } {
    state.inFlight ??= {};
    const existing = state.inFlight[id];
    const retry =
        existing !== undefined &&
        existing.parentVersion === spec.parentVersion &&
        existing.path === spec.path &&
        existing.hash === spec.hash &&
        existing.payloadType === spec.payloadType;
    if (retry && existing.baseStateTag !== undefined) {
        return {
            requestId: existing.requestId,
            baseStateTag: existing.baseStateTag,
            changed: false
        };
    }

    // Preserve the request ID when upgrading a receipt saved without a checkpoint.
    const requestId = retry ? existing.requestId : uuid();
    const baseStateTag = requireStateTag(state);
    state.inFlight[id] = { requestId, baseStateTag, ...spec };
    return { requestId, baseStateTag, changed: true };
}

function clearInFlightDoc(state: SyncState, id: DocumentId): void {
    if (state.inFlight !== undefined) {
        Reflect.deleteProperty(state.inFlight, id);
    }
}

function applyAcceptedDocument(
    state: SyncState,
    id: DocumentId,
    document: RemoteDocMeta,
    contentHash?: string
): void {
    state.remoteDocs[id] = {
        path: document.path,
        version: document.version,
        contentVersion: document.contentVersion,
        contentSize: document.contentSize
    };
    const doc = (state.docs[id] ??= {});
    doc.basePath = document.path;
    doc.baseVersion = document.version;
    if (contentHash !== undefined) {
        doc.baseContent = {
            version: document.contentVersion,
            hash: contentHash
        };
        doc.observedHash = contentHash;
    }
}

async function sendWithErrorHistory<T>(
    history: SyncHistory,
    label: string,
    send: () => Promise<T>
): Promise<T> {
    try {
        return await send();
    } catch (error) {
        if (error instanceof PermanentSyncError) {
            history.addHistoryEntry({
                status: SyncStatus.ERROR,
                message: error.message,
                details: { type: SyncType.SKIPPED, relativePath: label }
            });
        }

        throw error;
    }
}
