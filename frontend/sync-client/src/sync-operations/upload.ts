import { parseRequestId, type DocumentId, type RelativePath } from "../domain";
import { FileKind } from "../file-operations/filesystem-operations";
import { inspectFile, type LocalFile } from "../file-operations/streams";
import type { SyncJournal } from "../persistence/journal";
import { requireCheckpoint, type UploadReceipt } from "../persistence/state";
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

export async function uploadChanges(
    context: SyncContext,
    journal: SyncJournal,
    edits?: ReadonlySet<DocumentId>
): Promise<PassResult> {
    const { deferred, history } = context;
    const { steps, blocked, destination } = planUploads(
        journal.state,
        deferred.reasons,
        edits
    );

    for (const move of blocked) {
        deferred.dependent(move.id);
    }

    context.transfers.plan(steps.filter(hasContent).length);

    const occupied = new PathIndex();
    let replacement: ReturnType<typeof deletionDependencies> | undefined =
        undefined;

    // A skipped move leaves its source occupied for dependent moves.
    function defer(id: DocumentId, error?: SyncError): void {
        const source = journal.state.remoteDocs[id]?.path;
        if (source !== undefined) {
            occupied.reserve(source);
        }

        if (error) {
            deferred.reject(id, error);
        } else {
            deferred.dependent(id);
        }
    }

    for (const step of steps) {
        if (context.signal.aborted) {
            await journal.commit();
            return "complete";
        }

        const { id, path, kind } = step;
        if (deferred.reasons.has(id)) {
            continue;
        }

        if (kind === "delete") {
            replacement ??= deletionDependencies(
                journal.state,
                deferred.reasons.keys()
            );
            const upload = replacement(step);

            if (upload !== undefined) {
                defer(id, heldDeletion(history, path, upload));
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
            defer(id, result);
            continue;
        }

        if (result !== "complete") {
            await journal.commit();
            return result;
        }
    }

    await journal.commit();
    deferred.finish();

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

    // Every upload starts from the snapshot we just applied. A parked
    // file uses the version acknowledged by its previous step.
    const metadata = {
        requestId: parseRequestId(crypto.randomUUID()),
        baseStateTag: requireCheckpoint(journal.state).stateTag,
        parentVersionId: journal.state.remoteDocs[id]?.version ?? null,
        path: destination
    };
    const receipt: UploadReceipt = {
        kind: "upload",
        ...metadata,
        ...(snapshot && { hash: snapshot.hash })
    };

    journal.setOperation(id, receipt);
    await journal.commit();

    // A user can undo the deletion while the receipt is being saved.
    if (
        kind === "delete" &&
        !journal.hasOwner(path) &&
        (await fs.stat(path))?.kind === FileKind.File
    ) {
        journal.setOperation(id, undefined);
        await journal.commit();
        throw SyncError.localChange(path);
    }

    const request = snapshot
        ? transfers.track("upload", path, snapshot.size, async (report) =>
              service.putDocument(id, metadata, snapshot, report)
          )
        : service.putDocument(id, metadata);
    const reply = await request.catch((error: unknown) =>
        recordRejection(history, path, error)
    );

    if (reply instanceof SyncError) {
        journal.setOperation(id, undefined);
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

    const version =
        reply.type === "Deleted" ? reply.vaultUpdateId : reply.document.version;

    // Each PUT has a fresh request ID, so its event must advance the head.
    if (version <= headEventId) {
        throw SyncError.protocol("Upload returned an old event.", "automatic");
    }

    journal.setOperation(id, undefined);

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

        const confirmed = { ...doc };
        confirmed.basePath = document.path;
        confirmed.baseVersion = version;

        if (hasContent(step)) {
            confirmed.baseContent = { version, hash: document.contentHash };
            delete confirmed.changeGeneration;
        }

        journal.setDoc(id, confirmed);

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
    journal.setPendingStateTag(reply.stateTag);

    return "rescan";
}
