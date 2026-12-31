import {
    parseRequestId,
    type DocumentId,
    type RelativePath,
    documentKeys
} from "../domain";
import { FileKind } from "../file-operations/filesystem-operations";
import { inspectFile, type LocalFile } from "../file-operations/streams";
import type { SyncJournal } from "../persistence/journal";
import {
    requireCheckpoint,
    type InFlightDoc,
    type SyncSnapshot,
    documentIds
} from "../persistence/state";
import type { DocumentUpdateResponse } from "../services/http-response";
import { SyncError } from "../errors/errors";
import {
    describeWrite,
    SyncStatus,
    SyncType,
    type SyncHistory
} from "../tracing/sync-history";
import { PathIndex, pathsConflict } from "../utils/portable-path";
import type { PassResult, SyncContext } from "./reconcile";
import { allocateParkingPath, planMoves } from "./moves";
import { remoteDocMeta } from "./manifest";

interface UploadStep {
    id: DocumentId;
    path: RelativePath;
    // History uses the original name even after a temporary rename.
    from?: RelativePath;
    kind: "delete" | "park" | "rename" | "stage" | "write";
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
    { service, fs, history, signal, transfers }: SyncContext,
    journal: SyncJournal,
    excluded: ReadonlySet<DocumentId>,
    deferred: ReadonlyMap<DocumentId, RelativePath>,
    edits?: ReadonlySet<DocumentId>
): Promise<PassResult> {
    const skipped = new Set([...excluded, ...deferred.keys()]);
    const steps = planUploads(journal, skipped, edits);
    transfers.plan(steps.filter(hasContent).length);

    const blocked = new PathIndex();
    const destinationFor = uploadDestinations(journal, steps);
    let rejected: SyncError | undefined = undefined;
    let dependency: ReturnType<typeof deletionDependencies> | undefined =
        undefined;

    // A rejected move did not vacate its source. Follow the dependency
    // chain, including directory collisions, in upload order.
    function defer(id: DocumentId): void {
        const source = journal.state.remoteDocs[id]?.path;
        if (source !== undefined) {
            blocked.reserve(source);
        }

        skipped.add(id);
    }

    for (const step of steps) {
        if (signal.aborted) {
            await journal.commit();
            return "complete";
        }

        const { id, path, kind } = step;

        if (skipped.has(id)) {
            continue;
        }

        if (kind === "delete") {
            dependency ??= deletionDependencies(journal.state, skipped);
            const upload = dependency(step);

            if (upload !== undefined) {
                const held = heldDeletion(history, path, upload);
                rejected ??= held;
                defer(id);
                continue;
            }
        } else if (kind !== "park" && blocked.conflicts(path)) {
            defer(id);
            continue;
        }

        let snapshot: LocalFile | undefined = undefined;

        if (hasContent(step)) {
            try {
                snapshot = await inspectFile(fs, path, signal);
                signal.throwIfAborted();
            } catch (error) {
                // The previous acknowledgement was waiting for this receipt.
                await journal.commit();
                throw error;
            }

            if (
                !snapshot ||
                snapshot.hash !== journal.state.docs[id]?.observedHash
            ) {
                throw SyncError.localChange(path);
            }

            if (journal.files.isOversized(snapshot.size)) {
                defer(id);
                continue;
            }
        }

        const previous = journal.state.inFlight?.[id];
        const receipt = uploadReceipt(
            journal.state,
            id,
            destinationFor(step),
            snapshot
        );
        journal.setOperation(id, receipt);
        await journal.commit();

        // Persisting a receipt can take long enough for the user to undo
        // a removal. Withdraw the unsent request before scanning again.
        if (
            kind === "delete" &&
            !journal.hasOwner(path) &&
            (await fs.stat(path))?.kind === FileKind.File
        ) {
            journal.setOperation(id, previous);
            await journal.commit();
            throw SyncError.localChange(path);
        }

        const metadata = {
            requestId: receipt.requestId,
            baseStateTag: receipt.baseStateTag,
            parentVersionId: receipt.parentVersion,
            path: receipt.path
        };
        const request = snapshot
            ? transfers.track("upload", path, snapshot.size, async (report) =>
                  service.putDocument(id, metadata, snapshot, report)
              )
            : service.putDocument(id, metadata);

        const reply = await request.catch((error: unknown) => {
            if (
                !(error instanceof SyncError) ||
                error.failure.retry === "automatic"
            ) {
                throw error;
            }

            const { failure } = error;
            const localError =
                failure.action === "reduceFileSize" && failure.path !== path
                    ? new SyncError(
                          error.message,
                          { ...failure, path },
                          { cause: error }
                      )
                    : error;

            history.addHistoryEntry({
                status: SyncStatus.ERROR,
                error: localError.failure,
                details: { type: SyncType.SKIPPED, relativePath: path }
            });

            if (error.failure.retry === "manual") {
                throw error;
            }

            return localError;
        });

        // A size rejection affects only this file and its dependent moves.
        if (reply instanceof SyncError) {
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

    for (const id of documentKeys(journal.state.inFlight ?? {})) {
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

function hasContent(step: UploadStep): boolean {
    return step.kind === "write" || step.kind === "stage";
}

function heldDeletion(
    history: SyncHistory,
    path: RelativePath,
    upload: RelativePath
): SyncError {
    const error = new SyncError(
        `Holding deletion of “${path}” until “${upload}” can sync.`,
        {
            kind: "storage",
            action: "awaitUpload",
            retry: "nextSync",
            path,
            upload
        }
    );

    history.addHistoryEntry({
        status: SyncStatus.ERROR,
        details: { type: SyncType.SKIPPED, relativePath: path },
        error: error.failure
    });

    return error;
}

// Reserve every destination and temporary name for the whole pass. Upload
// blocked edits in place. Only new files and rename cycles need temporary
// names. The step keeps its local path for reads, diagnostics and history.
function uploadDestinations(
    journal: SyncJournal,
    steps: readonly UploadStep[]
): (step: UploadStep) => RelativePath | null {
    let occupied: PathIndex | undefined = undefined;

    return ({ id, kind, path }) => {
        if (kind === "delete") {
            return null;
        }

        if (kind === "stage") {
            const source = journal.state.remoteDocs[id]?.path;
            if (source !== undefined) {
                return source;
            }
        } else if (kind !== "park") {
            return path;
        }

        occupied ??= parkingIndex(journal.state, steps);
        const temporary = allocateParkingPath(
            occupied,
            path,
            id,
            journal.files
        );
        occupied.reserve(temporary);

        return temporary;
    };
}

// At the deletion barrier every write has either succeeded or been skipped.
// Index the latter once, including writes excluded since a previous rejection.
function deletionDependencies(
    state: SyncSnapshot,
    skipped: ReadonlySet<DocumentId>
): (step: UploadStep) => RelativePath | undefined {
    interface Candidate {
        path: RelativePath;
        generation: number;
    }

    const paths = new PathIndex<RelativePath>();
    const identified = new Map<string, Candidate>();
    let latest: Candidate | undefined = undefined;
    let unidentified: Candidate | undefined = undefined;

    for (const id of skipped) {
        const doc = state.docs[id];
        const file =
            doc?.oversized ??
            (doc?.observedHash !== undefined &&
            pendingUpload(state, id)?.kind === "write"
                ? doc
                : undefined);

        if (!file) {
            continue;
        }

        const candidate = {
            path: file.path,
            generation: doc?.changeGeneration ?? 0
        };
        paths.reserve(file.path, file.path);

        if (!latest || candidate.generation > latest.generation) {
            latest = candidate;
        }

        if (file.localId !== undefined) {
            identified.set(file.localId, candidate);
        } else if (
            !unidentified ||
            candidate.generation > unidentified.generation
        ) {
            unidentified = candidate;
        }
    }

    return ({ id, path }) => {
        for (const target of paths.candidates(path)) {
            if (pathsConflict(path, target)) {
                return target;
            }
        }

        // Stable adapter IDs distinguish independent files. Native IDs can
        // change on save, so require evidence from an earlier scan instead.
        const before = state.docs[id];
        const localId = before?.localId;
        if (localId !== undefined && identified.has(localId)) {
            return identified.get(localId)?.path;
        }

        const candidate = localId === undefined ? latest : unidentified;
        if (
            candidate &&
            candidate.generation >= (before?.changeGeneration ?? 0)
        ) {
            return candidate.path;
        }

        return undefined;
    };
}

// Plan against one snapshot, ordering deletes around their dependents.
function planUploads(
    { state, files }: SyncJournal,
    skipped: Set<DocumentId>,
    edits?: ReadonlySet<DocumentId>
): UploadStep[] {
    const steps: UploadStep[] = [];
    const pending: PendingMove[] = [];
    const deletes: UploadStep[] = [];

    for (const id of edits ?? documentIds(state)) {
        const change = pendingUpload(state, id);
        if (change?.kind === "delete") {
            if (!skipped.has(id)) {
                deletes.push(change);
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

    // Moves that need a deleted path (including through a chain of moves)
    // can only finish after deletion. Get their bytes acknowledged first.
    const after: UploadStep[] = [];
    const delayed = new PathIndex(deletes.map((step) => step.path));
    const writes = pending.some((move) => move.kind === "write");

    for (const { move, park } of plan.steps) {
        const { id, from, to, kind } = move;
        if (plan.blocked.has(move)) {
            skipped.add(id);
            continue;
        }

        const step: UploadStep = {
            id,
            ...(from !== undefined && { from }),
            path: to,
            kind: park ? "park" : kind
        };

        if (!writes) {
            after.push(step);
        } else if (park || !delayed.conflicts(to)) {
            steps.push(step);
        } else {
            if (from !== undefined) {
                delayed.reserve(from);
            }

            if (kind === "write") {
                steps.push({ ...step, kind: "stage" });
            }

            after.push({ ...step, kind: "rename" });
        }
    }

    return [...steps, ...deletes, ...after];
}

function parkingIndex(
    state: SyncSnapshot,
    steps: readonly UploadStep[]
): PathIndex {
    const occupied = new PathIndex();

    for (const remote of Object.values(state.remoteDocs)) {
        occupied.reserve(remote.path);
    }

    for (const step of steps) {
        if (step.kind === "write" || step.kind === "rename") {
            occupied.reserve(step.path);
        }
    }

    return occupied;
}

function uploadReceipt(
    state: SyncSnapshot,
    id: DocumentId,
    destination: RelativePath | null,
    snapshot?: LocalFile
): InFlightDoc {
    const remote = state.remoteDocs[id];
    const parentVersion = remote
        ? (state.docs[id]?.baseVersion ?? remote.version)
        : null;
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
        requestId: parseRequestId(crypto.randomUUID()),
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

    const doc = journal.state.docs[id];
    const version =
        reply.type === "Deleted" ? reply.vaultUpdateId : reply.document.version;

    if (reply.type === "Deleted") {
        journal.setRemote(id, undefined);
        journal.setDoc(id, undefined);

        history.addHistoryEntry({
            status: SyncStatus.SUCCESS,
            origin: "local",
            details: { type: SyncType.DELETE, relativePath: path }
        });
    } else {
        if (!doc) {
            throw new Error(`Missing document in upload plan: ${id}`);
        }

        const { document } = reply;
        // Winning the parent rules out any earlier timed-out attempts.
        const { unconfirmed: _unconfirmed, ...confirmed } = doc;

        if (snapshot) {
            delete confirmed.changeGeneration;
        }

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

        if (kind !== "park" && kind !== "stage") {
            history.addHistoryEntry({
                status: SyncStatus.SUCCESS,
                origin: "local",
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
