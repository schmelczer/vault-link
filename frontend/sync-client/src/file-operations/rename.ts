import type { FileSystemOperations } from "./filesystem-operations";
import type { SyncJournal } from "../persistence/journal";
import type {
    DocState,
    LocalOperation,
    DocumentId
} from "../persistence/state";
import { LocalChangesDuringReconciliation } from "../errors/errors";
import { inspectFile } from "./streams";
import { createParentDirectory, removeEmptyParents } from "./file-paths";

type Move = Extract<LocalOperation, { kind: "move" }>;

export async function moveFile(
    fs: FileSystemOperations,
    journal: SyncJournal,
    id: DocumentId,
    path: string
): Promise<void> {
    // A previous step may have parked this file under a temporary name.
    const doc = journal.state.docs[id];
    if (doc?.observedHash === undefined) {
        throw new LocalChangesDuringReconciliation(doc?.path);
    }

    const from = doc.path;
    const op: Move = {
        kind: "move",
        requestId: crypto.randomUUID(),
        from,
        path,
        expectedHash: doc.observedHash,
        recoverable: !fs.renameIfUnchanged && fs.recoverableRename !== undefined
    };

    await createParentDirectory(fs, path);
    await journal.beginFile(id, op);

    let committedFingerprint: string | undefined = undefined;

    if (fs.renameIfUnchanged) {
        const { localId, fingerprint } = doc;

        const committed = await fs.renameIfUnchanged(from, path, {
            ...(localId !== undefined && { localId }),
            ...(fingerprint !== undefined && { fingerprint })
        });
        committedFingerprint = committed?.fingerprint;
    } else if (op.recoverable) {
        if (!(await publishMove(fs, op, false))) {
            throw new LocalChangesDuringReconciliation(from);
        }
    } else {
        await fs.rename(from, path);
    }

    await finishMove(fs, journal, id, op, true, committedFingerprint);
    await removeEmptyParents(fs, from);
}

export async function recoverFileMoves(
    fs: FileSystemOperations,
    journal: SyncJournal
): Promise<void> {
    for (const [id, op] of Object.entries(journal.state.inFlight ?? {})) {
        if (op.kind === "move") {
            const published = op.recoverable
                ? await publishMove(fs, op, true)
                : await wasMoved(fs, op, journal.state.docs[id]);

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
