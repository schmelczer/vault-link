import type { FileSystemOperations } from "./filesystem-operations";
import type { SyncJournal } from "../persistence/journal";
import type {
    DocState,
    LocalOperation,
    DocumentId
} from "../persistence/state";
import {
    LocalChangesDuringReconciliation,
    rethrowUnlessStorageFull
} from "../errors/errors";
import { inspectFile } from "./streams";
import {
    createParentDirectory,
    removeEmptyParents,
    type Destination
} from "./file-paths";

type Move = Extract<LocalOperation, { kind: "move" }>;

export async function moveFile(
    fs: FileSystemOperations,
    journal: SyncJournal,
    id: DocumentId,
    { path, folders }: Destination
): Promise<boolean> {
    // A previous step may have parked this file under a temporary name.
    const { path: from, observedHash, ...expected } = journal.requireFile(id);
    const op: Move = {
        kind: "move",
        requestId: crypto.randomUUID(),
        from,
        path,
        expectedHash: observedHash,
        recoverable: fs.recoverableRename !== undefined
    };

    try {
        await createParentDirectory(fs, path);
    } catch (error) {
        rethrowUnlessStorageFull(error);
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
        } else if (op.recoverable) {
            if (!(await publishMove(fs, op, false))) {
                throw new LocalChangesDuringReconciliation(from);
            }
        } else {
            await fs.rename(from, path);
        }
    } catch (error) {
        // The file may already have moved. Keep its receipt for recovery.
        rethrowUnlessStorageFull(error);
        return false;
    }

    await finishMove(fs, journal, id, op, true, committedFingerprint);
    return true;
}

export async function recoverPathChanges(
    fs: FileSystemOperations,
    journal: SyncJournal
): Promise<void> {
    for (const [id, op] of Object.entries(journal.state.inFlight ?? {})) {
        const doc = journal.state.docs[id];

        if (op.kind === "delete" && doc?.path !== undefined) {
            // A history reset can discard the receipt before the scan.
            // If the file survived, its parent is still occupied.
            await removeEmptyParents(fs, doc.path);
        } else if (op.kind === "move") {
            const published = op.recoverable
                ? await publishMove(fs, op, true)
                : await wasMoved(fs, op, doc);

            await finishMove(fs, journal, id, op, published);
        }
    }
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
