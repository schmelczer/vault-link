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
    type SyncSnapshot
} from "../persistence/state";
import type { DocumentUpdateResponse } from "../services/http-response";
import { SyncError } from "../errors/errors";
import {
    describeWrite,
    SyncStatus,
    SyncType,
    type SyncHistory
} from "../tracing/sync-history";
import { PathIndex } from "../utils/portable-path";
import type { PassResult, SyncContext } from "./reconcile";
import { remoteDocMeta } from "./remote-snapshot";
import {
    planUploads,
    deletionDependencies,
    type UploadStep
} from "./upload-plan";

interface UploadOptions {
    blockedIds?: Iterable<DocumentId>;
    edits?: ReadonlySet<DocumentId>;
    retryIncoming?: boolean;
}

export async function uploadChanges(
    context: SyncContext,
    journal: SyncJournal,
    { blockedIds = [], edits, retryIncoming = false }: UploadOptions = {}
): Promise<PassResult> {
    const { steps, skipped, destination } = planUploads(
        journal.state,
        blockedIds,
        edits
    );
    context.transfers.plan(steps.filter(hasContent).length);

    const occupied = new PathIndex();
    let replacement: ReturnType<typeof deletionDependencies> | undefined =
        undefined;
    let rejected: SyncError | undefined = undefined;

    // A skipped move leaves its source occupied for dependent moves.
    function defer(id: DocumentId): void {
        const source = journal.state.remoteDocs[id]?.path;
        if (source !== undefined) {
            occupied.reserve(source);
        }

        skipped.add(id);
    }

    for (const step of steps) {
        if (context.signal.aborted) {
            await journal.commit();
            return "complete";
        }

        const { id, path, kind } = step;
        if (skipped.has(id)) {
            continue;
        }

        if (kind === "delete") {
            replacement ??= deletionDependencies(journal.state, skipped);
            const upload = replacement(step);

            if (upload !== undefined) {
                const held = heldDeletion(context.history, path, upload);
                rejected ??= held;
                defer(id);
                continue;
            }
        } else if (kind !== "park" && occupied.conflicts(path)) {
            defer(id);
            continue;
        }

        const result = await uploadOne(
            context,
            journal,
            step,
            destination(step, journal.state)
        );
        if (result instanceof SyncError) {
            rejected ??= result;
            defer(id);
            continue;
        }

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
    if (rejected && !retryIncoming) {
        throw rejected;
    }

    return "complete";
}

// Persist the request before sending it. Its acknowledgement can share
// the next request's commit, except when we have to stop and rescan.
async function uploadOne(
    { service, fs, history, signal, transfers }: SyncContext,
    journal: SyncJournal,
    step: UploadStep,
    destination: RelativePath | null
): Promise<PassResult | SyncError> {
    const { id, path, kind } = step;
    const snapshot = hasContent(step)
        ? await readVerifiedFile(fs, journal, step, signal)
        : undefined;

    const previous = journal.state.inFlight?.[id];
    const receipt = uploadReceipt(journal.state, id, destination, snapshot);
    journal.setOperation(id, receipt);
    await journal.commit();

    // A user can undo the deletion while the receipt is being saved.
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
    const reply = await request.catch((error: unknown) =>
        recordRejection(history, path, error)
    );

    if (reply instanceof SyncError) {
        journal.setOperation(id, previous);
        return reply;
    }

    const result = acknowledge(journal, step, reply, history);

    // A rename sends no bytes. Check for a save missed by the watcher.
    if (kind === "rename" && reply.type === "Accepted") {
        await readVerifiedFile(fs, journal, step, signal);
    }

    return result;
}

function recordRejection(
    history: SyncHistory,
    path: RelativePath,
    error: unknown
): SyncError {
    if (!(error instanceof SyncError) || error.failure.retry === "automatic") {
        throw error;
    }

    const { failure } = error;
    const reported =
        failure.action === "reduceFileSize" && failure.path !== path
            ? new SyncError(
                  error.message,
                  { ...failure, path },
                  { cause: error }
              )
            : error;

    history.addHistoryEntry({
        status: SyncStatus.ERROR,
        error: reported.failure,
        details: { type: SyncType.SKIPPED, relativePath: path }
    });

    if (failure.retry === "manual") {
        throw error;
    }

    return reported;
}

async function readVerifiedFile(
    fs: SyncContext["fs"],
    journal: SyncJournal,
    { id, path }: UploadStep,
    signal: AbortSignal
): Promise<LocalFile> {
    try {
        const snapshot = await inspectFile(fs, path, signal);
        signal.throwIfAborted();

        if (
            !snapshot ||
            snapshot.hash !== journal.state.docs[id]?.observedHash
        ) {
            throw SyncError.localChange(path);
        }

        return snapshot;
    } catch (error) {
        // Preserve any acknowledgement waiting for the next receipt.
        await journal.commit();
        throw error;
    }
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

    return recordRejection(history, path, error);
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
    step: UploadStep,
    reply: DocumentUpdateResponse,
    history: SyncHistory
): PassResult {
    const { id, kind, path, from } = step;
    const { headEventId, stateTag } = requireCheckpoint(journal.state);

    // A later peer change can supersede any committed request, including
    // a metadata-only rename. Keep the receipt until recovery checks it.
    if (reply.type === "Conflict") {
        journal.setPendingStateTag(stateTag);
        return { conflict: path, stateTag };
    }

    journal.setOperation(id, undefined);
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
        const doc = journal.state.docs[id];
        if (!doc) {
            throw new Error(`Missing document in upload plan: ${id}`);
        }

        const { document } = reply;

        // Winning the parent rules out any earlier timed-out attempts.
        const { unconfirmed: _unconfirmed, ...confirmed } = doc;
        confirmed.basePath = document.path;
        confirmed.baseVersion = version;

        if (hasContent(step)) {
            confirmed.baseContent = { version, hash: document.contentHash };
            delete confirmed.changeGeneration;
        }

        journal.setDoc(id, confirmed);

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
