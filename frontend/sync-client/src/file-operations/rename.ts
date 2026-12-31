import {
    parseRequestId,
    type DocumentId,
    type RelativePath,
    type RequestId,
    documentEntries
} from "../domain";
import type { FileSystemOperations } from "./filesystem-operations";
import type { SyncJournal } from "../persistence/journal";
import type { DocState, LocalOperation } from "../persistence/state";
import { SyncError } from "../errors/errors";
import { deferStorageError } from "./storage-errors";
import { inspectFile } from "./streams";
import {
    createParentDirectory,
    removeEmptyParents,
    type Destination
} from "./file-paths";

type Move = Extract<LocalOperation, { kind: "move" }>;

export interface PathRecovery {
    deferred: Map<DocumentId, RelativePath>;
    protectedPaths: Set<RelativePath>;
    pendingMoves: Set<RequestId>;
    failure?: SyncError;
}

export async function moveFile(
    fs: FileSystemOperations,
    journal: SyncJournal,
    id: DocumentId,
    { path, folders }: Destination,
    remotePath: RelativePath | undefined,
    defer: (error: unknown) => void
): Promise<boolean> {
    // A previous step may have parked this file under a temporary name.
    const { path: from, observedHash, ...expected } = journal.requireFile(id);
    const op: Move = {
        kind: "move",
        requestId: parseRequestId(crypto.randomUUID()),
        from,
        path,
        expectedHash: observedHash,
        ...(remotePath !== undefined && { remotePath }),
        recoverable: fs.recoverableRename !== undefined
    };

    try {
        await createParentDirectory(fs, path);
    } catch (error) {
        defer(error);
        return false;
    }

    await journal.beginFile(id, op);

    let committedFingerprint: string | undefined = undefined;

    try {
        if (fs.renameIfUnchanged) {
            const committed = await fs.renameIfUnchanged(
                from,
                path,
                expected,
                folders
            );
            committedFingerprint = committed?.fingerprint;
        } else if (!(await publishMove(fs, op, false))) {
            throw SyncError.localChange(from);
        }
    } catch (error) {
        // The file may already have moved. Keep its receipt for recovery.
        defer(error);
        return false;
    }

    await finishMove(fs, journal, id, op, true, committedFingerprint);

    if (
        !fs.renameIfUnchanged &&
        (await inspectFile(fs, path))?.hash !== observedHash
    ) {
        throw SyncError.localChange(path);
    }

    return true;
}

export async function recoverPathChanges(
    fs: FileSystemOperations,
    journal: SyncJournal,
    signal: AbortSignal
): Promise<PathRecovery> {
    const recovery: PathRecovery = {
        deferred: new Map(),
        protectedPaths: new Set(),
        pendingMoves: new Set()
    };

    for (const [id, op] of documentEntries(journal.state.inFlight ?? {})) {
        signal.throwIfAborted();

        const doc = journal.state.docs[id];

        if (op.kind === "delete" && doc?.path !== undefined) {
            // A history reset can discard the receipt before the scan.
            // If the file survived, its parent is still occupied.
            await removeEmptyParents(fs, doc.path);
        } else if (op.kind === "move") {
            let published = false;
            try {
                published = op.recoverable
                    ? await publishMove(fs, op, true)
                    : await wasMoved(fs, op, doc);
            } catch (error) {
                deferStorageError(recovery, error, op.path);

                // Either name can still hold the file until the move completes.
                recovery.deferred.set(id, op.path);
                recovery.protectedPaths.add(op.from);
                recovery.protectedPaths.add(op.path);
                recovery.pendingMoves.add(op.requestId);
                continue;
            }

            await finishMove(fs, journal, id, op, published);
        }
    }

    return recovery;
}

async function wasMoved(
    fs: FileSystemOperations,
    op: Move,
    doc: DocState | undefined
): Promise<boolean> {
    const dest = await fs.stat(op.path);

    if (!dest) {
        return false;
    }

    if (doc?.localId !== undefined) {
        return dest.localId === doc.localId;
    }

    return (
        !(await fs.stat(op.from)) &&
        (await inspectFile(fs, op.path))?.hash === op.expectedHash
    );
}

async function finishMove(
    fs: FileSystemOperations,
    journal: SyncJournal,
    id: DocumentId,
    op: Move,
    published: boolean,
    fingerprint?: string
): Promise<void> {
    const doc = journal.state.docs[id];
    const next = doc && { ...doc };

    if (published && next) {
        next.path = op.path;
        if (op.recoverable) {
            const moved = await fs.stat(op.path);
            if (moved?.publicationId !== undefined) {
                next.publicationId = moved.publicationId;
            }
        }

        if (op.remotePath !== undefined) {
            next.basePath = op.remotePath;
        }

        if (fingerprint === undefined) {
            delete next.fingerprint;
        } else {
            next.fingerprint = fingerprint;
        }

        await removeEmptyParents(fs, op.from);
    }

    await journal.finishFile(id, next);

    if (op.recoverable) {
        await fs.finishRename?.(op.path, op.requestId);
    }
}

async function publishMove(
    fs: FileSystemOperations,
    op: Move,
    recovering: boolean
): Promise<boolean> {
    if (!fs.recoverableRename) {
        throw new Error(
            "The adapter that started this file move is required for recovery"
        );
    }

    return fs.recoverableRename(op.from, op.path, op.requestId, recovering);
}
