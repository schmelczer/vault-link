import { inspectFile, type LocalFile } from "../file-operations/streams";
import type { SyncJournal } from "../persistence/journal";
import {
    requireStateTag,
    type DocumentId,
    type InFlightDoc,
    type RelativePath,
    type SyncSnapshot,
    documentIds
} from "../persistence/state";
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
import type { PassResult, SyncContext } from "./reconcile";
import { planMoves } from "./moves";
import { remoteDocMeta } from "./manifest";

interface UploadStep {
    id: DocumentId;
    path: RelativePath;
    kind: "delete" | "park" | "rename" | "write";
}

// Persist each request before sending it. Its acknowledgement can share
// the next request's commit, except when we have to stop and rescan.
export async function uploadChanges(
    { service, fs, history, signal }: SyncContext,
    journal: SyncJournal,
    excluded: ReadonlySet<DocumentId>
): Promise<PassResult> {
    const steps = planUploads(journal.state, excluded);

    for (const planned of steps) {
        if (signal.aborted) {
            await journal.commit();
            return "complete";
        }

        // Earlier acknowledgements may have freed or occupied parking names.
        const step =
            planned.kind === "park"
                ? {
                      ...planned,
                      path: parkingPath(planned, journal.state, steps)
                  }
                : planned;
        const { id, path, kind } = step;
        let snapshot: LocalFile | undefined = undefined;

        if (kind === "write") {
            snapshot = await inspectFile(fs, path);
            if (
                !snapshot ||
                snapshot.hash !== journal.state.docs[id]?.observedHash
            ) {
                throw new LocalChangesDuringReconciliation(path);
            }

            if (journal.files.isOversized(snapshot.size)) {
                continue;
            }
        }

        const receipt = uploadReceipt(journal.state, step, snapshot);
        journal.setOperation(id, receipt);
        await journal.commit();

        const reply = await service
            .putDocument(
                id,
                {
                    requestId: receipt.requestId,
                    baseStateTag: receipt.baseStateTag,
                    parentVersionId: receipt.parentVersion,
                    path: receipt.path
                },
                snapshot
            )
            .catch((error: unknown): never => {
                if (error instanceof PermanentSyncError) {
                    history.addHistoryEntry({
                        status: SyncStatus.ERROR,
                        message: error.message,
                        details: { type: SyncType.SKIPPED, relativePath: path }
                    });
                }

                throw error;
            });

        if (acknowledge(journal, step, reply, history, snapshot) === "rescan") {
            await journal.commit();
            return "rescan";
        }
    }

    for (const id of Object.keys(journal.state.inFlight ?? {})) {
        if (!excluded.has(id)) {
            journal.setOperation(id, undefined);
        }
    }

    await journal.commit();

    return "complete";
}

// Plan against one snapshot. Deletes free their paths before any moves.
function planUploads(
    state: SyncSnapshot,
    excluded: ReadonlySet<DocumentId>
): UploadStep[] {
    const steps: UploadStep[] = [];
    const pending: {
        id: DocumentId;
        to: RelativePath;
        needsContent: boolean;
    }[] = [];

    for (const id of documentIds(state)) {
        if (excluded.has(id)) {
            continue;
        }

        const doc = state.docs[id];
        const remote = state.remoteDocs[id];

        if (doc?.path === undefined) {
            if (remote !== undefined) {
                steps.push({ id, path: remote.path, kind: "delete" });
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

    for (const { move, park } of planMoves(
        pending,
        (item) => state.remoteDocs[item.id]?.path
    )) {
        const { id, to, needsContent } = move;
        const kind = needsContent ? "write" : "rename";

        steps.push({ id, path: to, kind: park ? "park" : kind });
    }

    return steps;
}

function parkingPath(
    { id, path }: UploadStep,
    state: SyncSnapshot,
    steps: readonly UploadStep[]
): RelativePath {
    const destinations = steps
        .filter((step) => step.kind === "write" || step.kind === "rename")
        .map((step) => step.path);

    return allocatePortablePath(path, id, [
        ...Object.values(state.remoteDocs).map((remote) => remote.path),
        ...destinations
    ]);
}

function uploadReceipt(
    state: SyncSnapshot,
    { id, kind, path }: UploadStep,
    snapshot?: LocalFile
): InFlightDoc {
    const remote = state.remoteDocs[id];
    const parentVersion = remote
        ? (state.docs[id]?.baseVersion ?? remote.version)
        : null;
    const destination = kind === "delete" ? null : path;
    const saved = state.inFlight?.[id];

    if (
        saved?.kind === "upload" &&
        saved.parentVersion === parentVersion &&
        saved.path === destination &&
        saved.hash === snapshot?.hash
    ) {
        return saved;
    }

    return {
        kind: "upload",
        requestId: crypto.randomUUID(),
        baseStateTag: requireStateTag(state),
        parentVersion,
        path: destination,
        ...(snapshot && { hash: snapshot.hash })
    };
}

function acknowledge(
    journal: SyncJournal,
    { id, kind, path }: UploadStep,
    reply: DocumentUpdateResponse,
    history: SyncHistory,
    snapshot?: LocalFile
): PassResult {
    // A conflicted content write may have committed before a later change.
    // Keep its receipt for upload-status on the next pass.
    if (reply.type !== "Conflict" || !snapshot) {
        journal.setOperation(id, undefined);
    }

    if (reply.type === "Conflict") {
        journal.setPendingStateTag(requireStateTag(journal.state));
        return "rescan";
    }

    if ((kind === "delete") !== (reply.type === "Deleted")) {
        throw new PermanentSyncError(
            `Unexpected response type for ${kind}: ${reply.type}`
        );
    }

    const doc = journal.state.docs[id];
    const version =
        reply.type === "Deleted" ? reply.vaultUpdateId : reply.document.version;

    if (reply.type === "Deleted") {
        journal.setRemote(id, undefined);
        journal.setDoc(id, undefined);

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
        journal.setDoc(id, {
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

        if (version <= (journal.state.headEventId ?? 0)) {
            // Incorporate the replayed base without replacing a newer snapshot.
            journal.setPendingStateTag(requireStateTag(journal.state));
            return "rescan";
        }

        const from = journal.state.remoteDocs[id]?.path;
        journal.setRemote(id, remoteDocMeta(document));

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

    const head = journal.state.headEventId;

    if (head !== undefined && version === head + 1) {
        journal.advance(version, reply.stateTag);
        return "complete";
    }

    // A gap means another document changed before this acknowledgement.
    if (head !== undefined && version > head) {
        journal.setPendingStateTag(reply.stateTag);
    }

    return "rescan";
}
