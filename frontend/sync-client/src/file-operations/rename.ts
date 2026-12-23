import type { FileSystemOperations } from "./filesystem-operations";
import { FileJournal } from "./file-journal";
import type { ClientStore } from "../persistence/store";
import type {
    DocState,
    LocalOperation,
    DocumentId
} from "../persistence/state";
import { LocalChangesDuringReconciliation } from "../errors/errors";
import { inspectFile } from "./streams";

type Move = Extract<LocalOperation, { kind: "move" }>;

export async function moveFile(
    fs: FileSystemOperations,
    journal: FileJournal,
    id: DocumentId,
    from: string,
    path: string
): Promise<void> {
    const doc = journal.changes.state.docs[id];
    if (doc?.observedHash === undefined) {
        throw new LocalChangesDuringReconciliation(from);
    }

    const op: Move = {
        kind: "move",
        requestId: crypto.randomUUID(),
        from,
        path,
        expectedHash: doc.observedHash,
        recoverable: !fs.renameIfUnchanged && fs.recoverableRename !== undefined
    };

    await journal.begin(id, op);

    if (fs.renameIfUnchanged) {
        const { localId, fingerprint } = doc;

        await fs.renameIfUnchanged(from, path, {
            ...(localId !== undefined && { localId }),
            ...(fingerprint !== undefined && { fingerprint })
        });
    } else if (op.recoverable) {
        if (!(await publishMove(fs, op, false))) {
            throw new LocalChangesDuringReconciliation(from);
        }
    } else {
        await fs.rename(from, path);
    }

    await finishMove(fs, journal, id, op, true);
}

export async function recoverFileMoves(
    fs: FileSystemOperations,
    store: ClientStore
): Promise<void> {
    const journal = new FileJournal(store, undefined);

    for (const [id, op] of Object.entries(store.state.inFlight ?? {})) {
        if (op.kind === "move") {
            const published = op.recoverable
                ? await publishMove(fs, op, true)
                : await wasMoved(fs, op, store.state.docs[id]);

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
    journal: FileJournal,
    id: DocumentId,
    op: Move,
    published: boolean
): Promise<void> {
    const doc = journal.changes.state.docs[id];
    const next = doc && { ...doc };

    if (published && next) {
        next.path = op.path;
        delete next.fingerprint;
    }

    await journal.finish(id, next);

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
