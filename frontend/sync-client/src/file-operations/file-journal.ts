import type {
    ClientStore,
    DocState,
    DocumentId,
    LocalOperation,
    SyncState
} from "../persistence/store";
import { hash } from "../utils/content-utils";
import type { FileSystemOperations } from "./filesystem-operations";
import { LocalChangesDuringReconciliation } from "../errors/errors";

// Persist the observed namespace, never the unexecuted tail of the plan. The
// complete snapshot advances only after the last filesystem operation.
export class FileJournal {
    private draft: SyncState | undefined;

    public constructor(
        private readonly store: ClientStore,
        private readonly checkpoint: string | undefined
    ) {}

    public async begin(
        id: DocumentId,
        operation: LocalOperation
    ): Promise<void> {
        const next = this.progress();
        const changed = new Set([id]);

        if (
            operation.kind !== "delete" &&
            next.docs[id]?.path !== operation.path
        ) {
            // A placeholder may still reserve a name that the new snapshot
            // vacates. Never take a path from a materialized document.
            const other = this.store.findDocumentId(operation.path);
            if (other !== undefined) {
                const doc = next.docs[other];
                if (doc?.observedHash !== undefined) {
                    throw new LocalChangesDuringReconciliation(operation.path);
                }

                if (doc) {
                    delete doc.path;
                    changed.add(other);
                }
            }

            if (operation.kind === "write") {
                (next.docs[id] ??= {}).path = operation.path;
            }
        }

        (next.inFlight ??= {})[id] = operation;
        await this.store.commitSync(next, changed);
    }

    public async finish(
        id: DocumentId,
        doc: DocState | undefined
    ): Promise<void> {
        const next = this.progress();
        if (doc) {
            next.docs[id] = { ...doc };
        } else {
            Reflect.deleteProperty(next.docs, id);
        }

        delete next.inFlight?.[id];
        await this.store.commitSync(next, new Set([id]));
    }

    private progress(): SyncState {
        if (!this.draft) {
            this.draft = this.store.cloneSync();
            if (
                this.checkpoint !== undefined &&
                this.checkpoint !== this.draft.stateTag
            ) {
                this.draft.pendingStateTag = this.checkpoint;
            }
        }

        return this.draft;
    }
}

export async function recoverFileMoves(
    fs: FileSystemOperations,
    store: ClientStore
): Promise<void> {
    const journal = new FileJournal(store, undefined);
    for (const [id, op] of Object.entries(store.state.inFlight ?? {})) {
        if (op.kind !== "move") {
            continue;
        }

        const doc = store.state.docs[id];
        let published = false;
        if (op.recoverable) {
            if (!fs.recoverableRename) {
                throw new Error(
                    "The adapter that started this file move is required for recovery"
                );
            }

            published = await fs.recoverableRename(
                op.from,
                op.path,
                op.requestId,
                true
            );
        } else {
            const dest = await fs.stat(op.path);
            if (dest && doc?.localId !== undefined) {
                published = dest.localId === doc.localId;
            } else if (dest && !(await fs.stat(op.from))) {
                const file = await fs.read(op.path);
                published =
                    file !== undefined &&
                    (await hash(file.content)) === op.expectedHash;
            }
        }

        const recovered = doc && { ...doc };
        if (published && recovered) {
            recovered.path = op.path;
            delete recovered.fingerprint;
        }

        await journal.finish(id, recovered);
        if (op.recoverable) {
            await fs.finishRename?.(op.path, op.requestId);
        }
    }
}
