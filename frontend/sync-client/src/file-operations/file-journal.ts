import type { ClientStore } from "../persistence/store";
import {
    withoutFile,
    type DocState,
    type DocumentId,
    type LocalOperation
} from "../persistence/state";
import { SyncChanges } from "../persistence/changes";
import { LocalChangesDuringReconciliation } from "../errors/errors";

// Persist the observed namespace, never the unexecuted tail of the plan. The
// complete snapshot advances only after the last filesystem operation.
export class FileJournal {
    public readonly changes: SyncChanges;

    public constructor(
        private readonly store: ClientStore,
        private readonly checkpoint: string | undefined
    ) {
        this.changes = new SyncChanges(store.state);
    }

    public async begin(
        id: DocumentId,
        operation: LocalOperation
    ): Promise<void> {
        const next = this.changes.state;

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
                    this.changes.setDoc(other, withoutFile(doc));
                }
            }

            if (operation.kind === "write") {
                this.changes.setDoc(id, {
                    ...next.docs[id],
                    path: operation.path
                });
            }
        }

        this.changes.setOperation(id, operation);
        await this.commit();
    }

    public async finish(
        id: DocumentId,
        doc: DocState | undefined
    ): Promise<void> {
        this.changes.setDoc(id, doc);
        this.changes.setOperation(id, undefined);
        await this.commit();
    }

    public async commit(): Promise<void> {
        if (
            this.checkpoint !== undefined &&
            this.checkpoint !== this.changes.state.stateTag
        ) {
            this.changes.pending(this.checkpoint);
        }

        await this.store.commitSync(this.changes);
    }
}
