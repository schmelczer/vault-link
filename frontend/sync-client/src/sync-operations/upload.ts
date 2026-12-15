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
import type { DocumentUpdateResponse } from "../services/types/DocumentUpdateResponse";
import {
    LocalChangesDuringReconciliation,
    PermanentSyncError
} from "../errors/errors";
import {
    describeWrite,
    SyncStatus,
    SyncType,
    type SyncHistory
} from "../tracing/sync-history";
import { toHashedSnapshot, type HashedSnapshot } from "../utils/content-utils";
import { allocatePortablePath } from "../utils/portable-path";
import { planMoves } from "./moves";
import { createUploadPayload } from "./content";
import { type Exclusion, remoteDocMeta } from "./manifest";

interface PendingDocUpload {
    id: DocumentId;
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
    service: Pick<SyncService, "putDocument">,
    fs: Pick<FileSystemOperations, "read">,
    history: SyncHistory,
    excluded: ReadonlyMap<DocumentId, Exclusion>,
    isStopped: () => boolean
): Promise<boolean> {
    const { deletes, pending } = planUploads(store.state, excluded);
    if (!deletes.length && !pending.length && !store.state.inFlight) {
        return false;
    }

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
        spec: Pick<InFlightDoc, "parentVersion" | "path">,
        snapshot?: HashedSnapshot
    ): Promise<DocumentUpdateResponse> {
        const saved = next.inFlight?.[id];
        const receipt: InFlightDoc =
            saved?.kind === "upload" &&
            saved.parentVersion === spec.parentVersion &&
            saved.path === spec.path &&
            saved.hash === snapshot?.hash
                ? saved
                : {
                      ...spec,
                      ...(snapshot && { hash: snapshot.hash }),
                      kind: "upload",
                      requestId: crypto.randomUUID(),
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
                ...(snapshot && {
                    content: createUploadPayload(snapshot.content)
                })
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

        const { id } = ready;
        const doc = next.docs[id];
        if (!doc) {
            throw new Error(`Missing document in upload plan: ${id}`);
        }

        const targetPath = park
            ? allocatePortablePath(ready.to, id, [
                  ...Object.values(next.remoteDocs).map((item) => item.path),
                  ...pending.map((item) => item.to)
              ])
            : ready.to;
        const remote = next.remoteDocs[id];
        const parentVersionId =
            remote === undefined ? null : (doc.baseVersion ?? remote.version);
        const snapshot =
            !park && ready.needsContent
                ? await readUpload(fs, targetPath, doc.observedHash)
                : undefined;
        if (snapshot && store.isOversized(snapshot.content.length)) {
            continue;
        }

        const reply = await sendWithReceipt(
            id,
            targetPath,
            { parentVersion: parentVersionId, path: targetPath },
            snapshot
        );
        if (reply.type === "Conflict") {
            return true;
        }

        if (reply.type !== "Accepted") {
            throw new PermanentSyncError(
                `Unexpected response type for document update: ${reply.type}`
            );
        }

        const { document } = reply;
        doc.basePath = document.path;
        doc.baseVersion = document.version;
        if (snapshot) {
            doc.baseContent = {
                version: document.contentVersion,
                hash: snapshot.hash
            };
        }

        if (document.version <= (next.headEventId ?? 0)) {
            // Record a replay as the local base, but keep the newer snapshot.
            next.pendingStateTag = requireStateTag(next);
            await commitProgress();
            return true;
        }

        next.remoteDocs[id] = remoteDocMeta(document);

        if (!park) {
            history.addHistoryEntry({
                status: SyncStatus.SUCCESS,
                message: "Document committed",
                details: describeWrite(remote?.path, targetPath),
                author: document.userId,
                timestamp: new Date(document.updatedDate)
            });
        }

        if (!advanceHead(document.version, reply.stateTag)) {
            await commitProgress();
            return true;
        }
    }

    for (const id of Object.keys(next.inFlight ?? {})) {
        if (!excluded.has(id)) {
            delete next.inFlight?.[id];
            changed.add(id);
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

function planUploads(
    state: Readonly<SyncState>,
    excluded: ReadonlyMap<DocumentId, Exclusion>
): { deletes: [DocumentId, RemoteDocMeta][]; pending: PendingDocUpload[] } {
    const deletes: [DocumentId, RemoteDocMeta][] = [];
    const pending: PendingDocUpload[] = [];

    for (const id of new Set([
        ...Object.keys(state.docs),
        ...Object.keys(state.remoteDocs)
    ])) {
        if (excluded.has(id)) {
            continue;
        }

        const doc = state.docs[id];
        const remote = state.remoteDocs[id];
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
            pending.push({ id, to: doc.path, needsContent });
        }
    }

    return { deletes, pending };
}

async function readUpload(
    fs: Pick<FileSystemOperations, "read">,
    path: RelativePath,
    expectedHash: string | undefined
): Promise<HashedSnapshot> {
    const raw = await fs.read(path);
    if (!raw) {
        throw new LocalChangesDuringReconciliation(path);
    }

    const snapshot = await toHashedSnapshot(raw);
    if (snapshot.hash !== expectedHash) {
        throw new LocalChangesDuringReconciliation(path);
    }

    return snapshot;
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
