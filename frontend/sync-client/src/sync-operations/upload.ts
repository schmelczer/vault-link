import { inspectFile, type LocalFile } from "../file-operations/streams";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import type { ClientStore } from "../persistence/store";
import { SyncChanges } from "../persistence/changes";
import {
    requireStateTag,
    type DocumentId,
    type InFlightDoc,
    type RelativePath,
    type RemoteDocMeta,
    type SyncSnapshot,
    documentIds
} from "../persistence/state";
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
import { allocatePortablePath } from "../utils/portable-path";
import type { PassResult } from "./reconcile";
import { planMoves } from "./moves";
import { remoteDocMeta } from "./manifest";

interface UploadStep {
    id: DocumentId;
    path: RelativePath;
    kind: "delete" | "park" | "rename" | "write";
}

interface PendingDocUpload {
    id: DocumentId;
    to: RelativePath;
    needsContent: boolean;
}

/**
 * Strictly read-only on disk: uploads local document deletes, creates, edits,
 * and renames atomically via `PUT /documents/{id}` (breaking rename cycles by
 * parking one document on the server).
 */
export async function uploadChanges(
    store: ClientStore,
    service: Pick<SyncService, "putDocument">,
    fs: Pick<FileSystemOperations, "read" | "streams">,
    history: SyncHistory,
    excluded: ReadonlySet<DocumentId>,
    signal: AbortSignal
): Promise<PassResult> {
    const { deletes, pending } = planUploads(store.state, excluded);
    const changes = new SyncChanges(store.state);

    // Free paths first. Allocate parking names against the acknowledged
    // namespace as we go, since a previous move may have freed a path.
    function* steps(): Generator<UploadStep> {
        for (const [id, remote] of deletes) {
            yield { id, path: remote.path, kind: "delete" };
        }

        for (const { move, park } of planMoves(
            pending,
            (item) => changes.state.remoteDocs[item.id]?.path
        )) {
            const { id, to, needsContent } = move;

            if (park) {
                const path = allocatePortablePath(to, id, [
                    ...Object.values(changes.state.remoteDocs).map(
                        (item) => item.path
                    ),
                    ...pending.map((item) => item.to)
                ]);

                yield { id, path, kind: "park" };
            } else {
                yield { id, path: to, kind: needsContent ? "write" : "rename" };
            }
        }
    }

    for (const step of steps()) {
        if (signal.aborted) {
            await store.commitSync(changes);
            return "complete";
        }

        const { id, path, kind } = step;
        const doc = changes.state.docs[id];
        const remote = changes.state.remoteDocs[id];

        if (kind !== "delete" && !doc) {
            throw new Error(`Missing document in upload plan: ${id}`);
        }

        const snapshot =
            kind === "write"
                ? await readUpload(fs, path, doc?.observedHash)
                : undefined;

        if (snapshot && store.files.isOversized(snapshot.size)) {
            continue;
        }

        const parentVersion = remote
            ? (doc?.baseVersion ?? remote.version)
            : null;
        const destination = kind === "delete" ? null : path;
        const saved = changes.state.inFlight?.[id];
        const receipt: InFlightDoc =
            saved?.kind === "upload" &&
            saved.parentVersion === parentVersion &&
            saved.path === destination &&
            saved.hash === snapshot?.hash
                ? saved
                : {
                      parentVersion,
                      path: destination,
                      ...(snapshot && { hash: snapshot.hash }),
                      kind: "upload",
                      requestId: crypto.randomUUID(),
                      baseStateTag: requireStateTag(changes.state)
                  };

        changes.setOperation(id, receipt);
        await store.commitSync(changes);

        const reply = await sendWithErrorHistory(history, path, async () =>
            service.putDocument(
                id,
                {
                    requestId: receipt.requestId,
                    baseStateTag: receipt.baseStateTag,
                    parentVersionId: receipt.parentVersion,
                    path: receipt.path
                },
                snapshot
            )
        );

        // Persist progress with the next receipt or before requesting a fresh snapshot.
        if (acknowledge(changes, step, reply, history, snapshot) === "rescan") {
            await store.commitSync(changes);
            return "rescan";
        }
    }

    for (const id of Object.keys(changes.state.inFlight ?? {})) {
        if (!excluded.has(id)) {
            changes.setOperation(id, undefined);
        }
    }

    await store.commitSync(changes);

    return "complete";
}

function acknowledge(
    changes: SyncChanges,
    { id, kind, path }: UploadStep,
    reply: DocumentUpdateResponse,
    history: SyncHistory,
    snapshot?: LocalFile
): PassResult {
    // A conflicted content write may have committed before a later change.
    // Keep its receipt for upload-status on the next pass.
    if (reply.type !== "Conflict" || !snapshot) {
        changes.setOperation(id, undefined);
    }

    if (reply.type === "Conflict") {
        changes.pending(requireStateTag(changes.state));
        return "rescan";
    }

    if ((kind === "delete") !== (reply.type === "Deleted")) {
        throw new PermanentSyncError(
            `Unexpected response type for ${kind}: ${reply.type}`
        );
    }

    const doc = changes.state.docs[id];
    const version =
        reply.type === "Deleted" ? reply.vaultUpdateId : reply.document.version;

    if (reply.type === "Deleted") {
        changes.setRemote(id, undefined);
        changes.setDoc(id, undefined);

        history.addHistoryEntry({
            status: SyncStatus.SUCCESS,
            message: "Document deleted",
            details: { type: SyncType.DELETE, relativePath: path }
        });
    } else {
        if (!doc) {
            throw new Error(`Missing document in upload plan: ${id}`);
        }

        const { document } = reply;
        changes.setDoc(id, {
            ...doc,
            basePath: document.path,
            baseVersion: version,
            ...(snapshot && {
                baseContent: {
                    version: document.contentVersion,
                    hash: snapshot.hash
                }
            })
        });

        if (version <= (changes.state.headEventId ?? 0)) {
            // Incorporate the replayed base without replacing a newer snapshot.
            changes.pending(requireStateTag(changes.state));
            return "rescan";
        }

        const from = changes.state.remoteDocs[id]?.path;
        changes.setRemote(id, remoteDocMeta(document));

        if (kind !== "park") {
            history.addHistoryEntry({
                status: SyncStatus.SUCCESS,
                message: "Document committed",
                details: describeWrite(from, path),
                author: document.userId,
                timestamp: new Date(document.updatedDate)
            });
        }
    }

    const head = changes.state.headEventId;

    if (head !== undefined && version === head + 1) {
        changes.advance(version, reply.stateTag);
        return "complete";
    }

    // A gap means another document changed before this acknowledgement.
    if (head !== undefined && version > head) {
        changes.pending(reply.stateTag);
    }

    return "rescan";
}

function planUploads(
    state: SyncSnapshot,
    excluded: ReadonlySet<DocumentId>
): { deletes: [DocumentId, RemoteDocMeta][]; pending: PendingDocUpload[] } {
    const deletes: [DocumentId, RemoteDocMeta][] = [];
    const pending: PendingDocUpload[] = [];

    for (const id of documentIds(state)) {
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
    fs: Pick<FileSystemOperations, "read" | "streams">,
    path: RelativePath,
    expectedHash: string | undefined
): Promise<LocalFile> {
    const snapshot = await inspectFile(fs, path);
    if (!snapshot || snapshot.hash !== expectedHash) {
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
