import { inspectFile, type LocalFile } from "../file-operations/streams";
import type { SyncJournal } from "../persistence/journal";
import {
    requireCheckpoint,
    type DocumentId,
    type InFlightDoc,
    type RelativePath,
    type SyncSnapshot,
    documentIds
} from "../persistence/state";
import type { DocumentUpdateResponse } from "../services/types/DocumentUpdateResponse";
import {
    LocalChangesDuringReconciliation,
    PermanentSyncError,
    UploadSizeError
} from "../errors/errors";
import {
    describeWrite,
    SyncStatus,
    SyncType,
    type SyncHistory
} from "../tracing/sync-history";
import { PathIndex } from "../utils/portable-path";
import type { PassResult, SyncContext } from "./reconcile";
import { allocateParkingPath, planMoves } from "./moves";
import { remoteDocMeta } from "./manifest";

interface UploadStep {
    id: DocumentId;
    path: RelativePath;
    // History uses the original name even after a temporary rename.
    from?: RelativePath | undefined;
    kind: "delete" | "park" | "rename" | "write";
}

interface PendingMove {
    id: DocumentId;
    from: RelativePath | undefined;
    to: RelativePath;
    kind: "write" | "rename";
}

// A scan updates the fingerprint before the server acknowledges the bytes.
// The planner and the activity view must compare against the same merge base.
export function pendingUpload(
    state: SyncSnapshot,
    id: DocumentId
):
    | PendingMove
    | { kind: "delete"; id: DocumentId; path: RelativePath }
    | undefined {
    const doc = state.docs[id];
    const remote = state.remoteDocs[id];

    // During a download the disk can already have the new name while
    // remoteDocs still describes the previous checkpoint.
    const pathsCurrent = state.pendingStateTag === undefined;
    if (doc?.path === undefined) {
        return pathsCurrent && remote
            ? { kind: "delete", id, path: remote.path }
            : undefined;
    }

    const needsContent =
        doc.observedHash !== undefined &&
        (doc.observedHash !== doc.baseContent?.hash ||
            (pathsCurrent && !remote));
    const needsRename =
        pathsCurrent && remote !== undefined && doc.path !== remote.path;

    if (!needsContent && !needsRename) {
        return undefined;
    }

    return {
        id,
        from: remote?.path,
        to: doc.path,
        kind: needsContent ? "write" : "rename"
    };
}

// Persist each request before sending it. Its acknowledgement can share
// the next request's commit, except when we have to stop and rescan.
export async function uploadChanges(
    { service, fs, history, signal }: SyncContext,
    journal: SyncJournal,
    excluded: ReadonlySet<DocumentId>,
    deferred: ReadonlyMap<DocumentId, RelativePath>
): Promise<PassResult> {
    const skipped = new Set([...excluded, ...deferred.keys()]);
    const steps = planUploads(journal, skipped);
    const blocked = new PathIndex();
    let rejected: UploadSizeError | undefined = undefined;

    // A rejected move did not vacate its source. Follow the dependency
    // chain, including directory collisions, in upload order.
    function defer(id: DocumentId): void {
        const source = journal.state.remoteDocs[id]?.path;
        if (source !== undefined) {
            blocked.reserve(source);
        }

        skipped.add(id);
    }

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
                      path: parkingPath(planned, journal, steps)
                  }
                : planned;
        const { id, path, kind } = step;

        if (kind !== "delete" && blocked.conflicts(path)) {
            defer(id);
            continue;
        }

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
                defer(id);
                continue;
            }
        }

        const previous = journal.state.inFlight?.[id];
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
            .catch((error: unknown) => {
                if (error instanceof PermanentSyncError) {
                    history.addHistoryEntry({
                        status: SyncStatus.ERROR,
                        message: error.message,
                        details: { type: SyncType.SKIPPED, relativePath: path }
                    });

                    if (snapshot && error.status === 413) {
                        return new UploadSizeError(path, error);
                    }
                }

                throw error;
            });

        if (reply instanceof UploadSizeError) {
            rejected ??= reply;
            defer(id);
            journal.setOperation(id, previous);
            continue;
        }

        const result = acknowledge(journal, step, reply, history, snapshot);
        if (result !== "complete") {
            await journal.commit();
            return result;
        }
    }

    for (const id of Object.keys(journal.state.inFlight ?? {})) {
        if (!skipped.has(id)) {
            journal.setOperation(id, undefined);
        }
    }

    await journal.commit();

    // Deferred downloads need a retry. The size rejection is already in history.
    if (rejected && deferred.size === 0) {
        throw rejected;
    }

    return "complete";
}

// Plan against one snapshot. Deletes free their paths before any moves.
function planUploads(
    { state, files }: SyncJournal,
    skipped: Set<DocumentId>
): UploadStep[] {
    const steps: UploadStep[] = [];
    const pending: PendingMove[] = [];

    for (const id of documentIds(state)) {
        const change = pendingUpload(state, id);
        if (change?.kind === "delete") {
            if (!skipped.has(id)) {
                steps.push(change);
            }
        } else if (change) {
            pending.push(change);
        }
    }

    const plan = planMoves(pending);

    // A conflict name chosen after the scan may itself be ignored.
    for (const move of pending) {
        if (skipped.has(move.id) || files.isIgnored(move.to)) {
            plan.block(move);
        }
    }

    for (const { move, park } of plan.steps) {
        const { id, from, to, kind } = move;
        if (plan.blocked.has(move)) {
            skipped.add(id);
            continue;
        }

        steps.push({ id, from, path: to, kind: park ? "park" : kind });
    }

    return steps;
}

function parkingPath(
    { id, path }: UploadStep,
    { state, files }: SyncJournal,
    steps: readonly UploadStep[]
): RelativePath {
    const occupied = new PathIndex();

    for (const remote of Object.values(state.remoteDocs)) {
        occupied.reserve(remote.path);
    }

    for (const step of steps) {
        if (step.kind === "write" || step.kind === "rename") {
            occupied.reserve(step.path);
        }
    }

    return allocateParkingPath(occupied, path, id, files);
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
        baseStateTag: requireCheckpoint(state).stateTag,
        parentVersion,
        path: destination,
        ...(snapshot && { hash: snapshot.hash })
    };
}

function acknowledge(
    journal: SyncJournal,
    { id, kind, path, from }: UploadStep,
    reply: DocumentUpdateResponse,
    history: SyncHistory,
    snapshot?: LocalFile
): PassResult {
    const { headEventId, stateTag } = requireCheckpoint(journal.state);

    // A conflicted content write may have committed before a later change.
    // Keep its receipt for upload-status on the next pass.
    if (reply.type !== "Conflict" || !snapshot) {
        journal.setOperation(id, undefined);
    }

    if (reply.type === "Conflict") {
        journal.setPendingStateTag(stateTag);
        return { conflict: path, stateTag };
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
        // Winning the parent rules out any earlier timed-out attempts.
        const { unconfirmed: _unconfirmed, ...confirmed } = doc;
        journal.setDoc(id, {
            ...confirmed,
            basePath: document.path,
            baseVersion: version,
            ...(snapshot && {
                baseContent: {
                    version: document.contentVersion,
                    hash: snapshot.hash
                }
            })
        });

        if (version <= headEventId) {
            // Incorporate the replayed base without replacing a newer snapshot.
            journal.setPendingStateTag(stateTag);
            return "rescan";
        }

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

    if (version === headEventId + 1) {
        journal.advance(version, reply.stateTag);
        return "complete";
    }

    // A gap means another document changed before this acknowledgement.
    if (version > headEventId) {
        journal.setPendingStateTag(reply.stateTag);
    }

    return "rescan";
}
