import { v4 as uuid } from "uuid";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import type {
    ClientStore,
    DocState,
    DocumentId,
    InFlightDoc,
    RelativePath,
    RemoteDocMeta,
    SyncState,
    VaultUpdateId
} from "../persistence/store";
import type { SyncService } from "../services/sync-service";
import type { PushContent } from "../services/types/PushContent";
import type { DocumentUpdateResponse } from "../services/types/DocumentUpdateResponse";
import type { VaultDocument } from "../services/types/VaultDocument";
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
import { allocatePortablePath } from "../utils/portable-path";
import { planMoves } from "./moves";
import { createUploadPayload, fetchMergeBase } from "./content";
import { type Exclusion, remoteDocMeta } from "./manifest";

interface PendingDocUpload {
    id: DocumentId;
    doc: DocState;
    to: RelativePath;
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
    excluded: ReadonlyMap<DocumentId, Exclusion>,
    isStopped: () => boolean
): Promise<boolean> {
    const maxDiffBaseSize = store.settings.diffCacheSizeMB * 1024 * 1024;
    const next = store.cloneSync();
    const changed = new Set<DocumentId>();
    async function commitProgress(): Promise<void> {
        if (!changed.size) {
            return;
        }

        await store.commitSync(next, changed);
        changed.clear();
    }

    const flushIfStopped = async (): Promise<boolean> => {
        if (!isStopped()) {
            return false;
        }

        await commitProgress();

        return true;
    };

    const advanceHead = (version: VaultUpdateId, stateTag: string): boolean => {
        if (
            next.headEventId !== undefined &&
            version === next.headEventId + 1
        ) {
            next.headEventId = version;
            next.stateTag = stateTag;
            return true;
        }

        if (next.headEventId !== undefined && version > next.headEventId) {
            // Another document changed before this acknowledgement. On the next
            // pass validate its history and fetch the complete vault snapshot.
            next.pendingStateTag = stateTag;
        }

        return false;
    };

    async function sendWithReceipt(
        id: DocumentId,
        label: RelativePath,
        spec: Omit<InFlightDoc, "kind" | "requestId" | "baseStateTag">,
        content?: PushContent
    ): Promise<DocumentUpdateResponse> {
        const saved = next.inFlight?.[id];
        const receipt: InFlightDoc =
            saved?.kind === "upload" &&
            saved.parentVersion === spec.parentVersion &&
            saved.path === spec.path &&
            saved.hash === spec.hash &&
            saved.payloadType === spec.payloadType
                ? saved
                : {
                      ...spec,
                      kind: "upload",
                      requestId: uuid(),
                      baseStateTag: requireStateTag(next)
                  };
        if (receipt !== saved) {
            (next.inFlight ??= {})[id] = receipt;
            changed.add(id);
        }

        await commitProgress();

        const reply = await sendWithErrorHistory(history, label, async () =>
            service.putDocument(id, {
                requestId: receipt.requestId,
                baseStateTag: receipt.baseStateTag,
                parentVersionId: spec.parentVersion,
                path: spec.path,
                ...(content === undefined ? {} : { content })
            })
        );
        changed.add(id);
        if (reply.type !== "Conflict" || spec.parentVersion !== null) {
            delete next.inFlight?.[id];
        }

        if (reply.type === "Conflict") {
            // Reconcile a rejected create against history too. A deleted
            // document can have no live entry even at the same snapshot head.
            next.pendingStateTag = requireStateTag(next);
            await commitProgress();
        }

        return reply;
    }

    // Classify all local document mutations against the latest remote state.
    const deletes: [DocumentId, RemoteDocMeta][] = [];
    const pending: PendingDocUpload[] = [];

    for (const id of new Set([
        ...Object.keys(next.docs),
        ...Object.keys(next.remoteDocs)
    ])) {
        if (excluded.has(id)) {
            continue;
        }

        const doc = next.docs[id];
        const remote = next.remoteDocs[id];
        if (doc?.path === undefined) {
            if (remote !== undefined) {
                deletes.push([id, remote]);
            }

            continue;
        }

        const needsContent =
            doc.observedHash !== undefined &&
            (remote === undefined ||
                doc.observedHash !== doc.baseContent?.hash);
        const needsRename = remote !== undefined && doc.path !== remote.path;
        if (needsContent || needsRename) {
            pending.push({ id, doc, to: doc.path, needsContent });
        }
    }

    // 1. Upload deletes first so freed paths are available for creates/renames.
    for (const [id, remote] of deletes) {
        if (await flushIfStopped()) {
            return false;
        }

        const doc = next.docs[id];
        const reply = await sendWithReceipt(id, remote.path, {
            parentVersion: doc?.baseVersion ?? remote.version,
            path: null
        });
        if (reply.type === "Conflict") {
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
            details: { type: SyncType.DELETE, relativePath: remote.path }
        });

        if (!advanceHead(reply.vaultUpdateId, reply.stateTag)) {
            await commitProgress();
            return true;
        }
    }

    // 2. Upload creates, edits, and renames in topological order (parking cycles).
    for (const { move: ready, park } of planMoves(
        pending,
        (op) => next.remoteDocs[op.id]?.path
    )) {
        if (await flushIfStopped()) {
            return false;
        }

        const { id, doc } = ready;
        const targetPath = park
            ? allocatePortablePath(ready.to, id, [
                  ...Object.values(next.remoteDocs).map((item) => item.path),
                  ...pending.map((item) => item.to)
              ])
            : ready.to;
        const remote = next.remoteDocs[id];
        const parentVersionId =
            remote === undefined ? null : (doc.baseVersion ?? remote.version);
        let contentHash: string | undefined = undefined;
        let payload: PushContent | undefined = undefined;

        if (!park && ready.needsContent) {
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
                receipt?.kind === "upload" &&
                receipt.payloadType === "Snapshot" &&
                receipt.parentVersion === parentVersionId &&
                receipt.path === targetPath &&
                receipt.hash === contentHash;
            let base: Uint8Array | undefined = undefined;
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
                    doc.baseContent.version,
                    requireStateTag(next)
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

        const reply = await sendWithReceipt(
            id,
            targetPath,
            {
                parentVersion: parentVersionId,
                path: targetPath,
                ...(contentHash !== undefined && { hash: contentHash }),
                ...(payload && { payloadType: payload.type })
            },
            payload
        );
        if (reply.type === "Conflict") {
            return true;
        }

        if (reply.type !== "Accepted") {
            throw new PermanentSyncError(
                `Unexpected response type for document update: ${reply.type}`
            );
        }

        if (reply.document.version <= (next.headEventId ?? 0)) {
            // A replay describes the historical commit, not current membership.
            // Never install it over a newer snapshot, even if the next GET would be 304.
            next.pendingStateTag = requireStateTag(next);
            doc.basePath = reply.document.path;
            doc.baseVersion = reply.document.version;
            if (contentHash !== undefined) {
                doc.baseContent = {
                    version: reply.document.contentVersion,
                    hash: contentHash
                };
            }

            await commitProgress();
            return true;
        }

        const previousPath = remote?.path;
        applyAcceptedDocument(next, id, reply.document, contentHash);

        if (!park) {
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
        }

        if (!advanceHead(reply.document.version, reply.stateTag)) {
            await commitProgress();
            return true;
        }
    }

    if (next.inFlight !== undefined && Object.keys(next.inFlight).length > 0) {
        for (const id of Object.keys(next.inFlight)) {
            if (!excluded.has(id)) {
                Reflect.deleteProperty(next.inFlight, id);
                changed.add(id);
            }
        }

        if (!Object.keys(next.inFlight).length) {
            delete next.inFlight;
        }
    }

    await commitProgress();

    return false;
}

export function requireStateTag(state: SyncState): string {
    if (state.stateTag === undefined) {
        throw new PermanentSyncError("Missing vault snapshot checkpoint");
    }

    return state.stateTag;
}

function applyAcceptedDocument(
    state: SyncState,
    id: DocumentId,
    document: VaultDocument,
    contentHash?: string
): void {
    state.remoteDocs[id] = remoteDocMeta(document);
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
