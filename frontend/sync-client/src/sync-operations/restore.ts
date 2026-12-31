import {
    parseDocumentId,
    parseRelativePath,
    parseRequestId,
    parseVaultUpdateId,
    type PathInput,
    type UpdateIdInput
} from "../domain";
import { SyncError } from "../errors/errors";
import { FileKind } from "../file-operations/filesystem-operations";
import { validatePath } from "../file-operations/local-paths";
import { inspectFile } from "../file-operations/streams";
import { requireCheckpoint, type RemoteDocMeta } from "../persistence/state";
import type {
    DeletedDocument,
    DocumentVersion
} from "../services/sync-service";
import { DocumentSyncStatus, type SyncSession } from "../sync-session";

// Restoring from trash creates a new document at an unoccupied path.
export async function restoreDeleted(
    session: SyncSession,
    entry: DeletedDocument,
    path: PathInput
): Promise<void> {
    const { service } = session;
    const signal = service.session;

    await requireFreePath(session, path);
    signal.throwIfAborted();

    try {
        const result = await service.putDocument(
            parseDocumentId(crypto.randomUUID()),
            {
                requestId: parseRequestId(crypto.randomUUID()),
                parentVersionId: null,
                path: parseRelativePath(path),
                baseStateTag: entry.stateTag,
                restoreFrom: entry.deletedVersion
            }
        );

        if (result.type !== "Accepted") {
            throw restoreConflict(
                "The destination is taken or this deletion is no longer available. Choose another path or refresh the list.",
                "chooseRestorePath",
                path
            );
        }
    } finally {
        // A lost acknowledgement can still mean a successful restore.
        session.requestSync();
    }
}

// Restoring a version edits the existing document. Its parent and the
// local bytes must still be current after downloading the old content.
export async function restoreVersion(
    session: SyncSession,
    version: DocumentVersion,
    expectedContentVersion: UpdateIdInput
): Promise<void> {
    const { store, service, fs } = session;
    const signal = service.session;
    const id = parseDocumentId(version.documentId);
    const expected = parseVaultUpdateId(expectedContentVersion);
    const target = store.state.remoteDocs[id];

    function requireCurrent(): RemoteDocMeta {
        if (
            target?.contentVersion !== expected ||
            store.state.remoteDocs[id] !== target ||
            store.findDocumentId(target.path) !== id ||
            session.documentStatus(target.path) !==
                DocumentSyncStatus.UP_TO_DATE
        ) {
            throw waitForSync();
        }

        signal.throwIfAborted();
        return target;
    }

    const { path, contentSize, version: parentVersionId } = requireCurrent();
    const { stateTag: baseStateTag } = requireCheckpoint(store.state);

    try {
        const content = await service.getDocumentVersionContent(version);
        requireCurrent();

        const doc = store.state.docs[id];
        const info = await fs.stat(path);
        const unchanged =
            doc !== undefined &&
            info?.kind === FileKind.File &&
            info.localId === doc.localId &&
            info.size === contentSize &&
            (await inspectFile(fs, path, signal))?.hash === doc.observedHash;

        requireCurrent();
        if (!unchanged) {
            session.scheduler.localFilesChanged([path]);
            throw waitForSync();
        }

        const result = await service.putDocument(
            id,
            {
                requestId: parseRequestId(crypto.randomUUID()),
                baseStateTag,
                parentVersionId,
                path
            },
            { content: new Uint8Array(content), hash: version.contentHash }
        );

        if (result.type !== "Accepted") {
            throw restoreConflict(
                "The file changed before this version could be restored. Review its latest history and try again.",
                "reviewHistory",
                path
            );
        }
    } finally {
        session.requestSync();
    }
}

async function requireFreePath(
    { fs, store }: SyncSession,
    path: PathInput
): Promise<void> {
    validatePath(path);

    if (store.isMetadata(path) || store.containsMetadata(path)) {
        throw SyncError.settings(
            "Choose a destination outside the client metadata."
        );
    }

    // Include paths the watcher may not have reported yet.
    if (fs.listPortablePaths) {
        const { files, folders } = await fs.listPortablePaths(path);
        validatePath(path, files, folders);
        return;
    }

    const { files, blocked } = await fs.listFilesRecursively({
        readOnly: true
    });
    validatePath(path, [...files.map((file) => file.path), ...blocked]);

    if (await fs.stat(path)) {
        throw restoreConflict(
            "The restore destination is already occupied.",
            "chooseRestorePath",
            path
        );
    }
}

function waitForSync(): SyncError {
    return new SyncError(
        "Wait for the current file to sync before restoring a version.",
        { kind: "conflict", action: "syncBeforeRestore", retry: "manual" }
    );
}

function restoreConflict(
    message: string,
    action: "chooseRestorePath" | "reviewHistory",
    path: PathInput
): SyncError {
    return new SyncError(message, {
        kind: "conflict",
        action,
        retry: "manual",
        path
    });
}
