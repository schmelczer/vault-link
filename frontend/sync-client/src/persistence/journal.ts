import {
    createEmptySyncState,
    hasPendingOperations,
    observedFile,
    withoutFile,
    type LocalOperation,
    type DocState,
    type DocumentId,
    type FileRevision,
    type MaterializedFile,
    type PendingOperation,
    type RemoteDocMeta,
    type SyncSnapshot,
    type SyncState
} from "./state";
import type { ClientStore } from "./store";
import { LocalChangesDuringReconciliation } from "../errors/errors";

// One journal spans a pass. Only commit publishes a new snapshot to readers.
// Copy each table on its first edit, keeping previous snapshots immutable.
export class SyncJournal {
    private next: SyncState;
    private ids = new Set<DocumentId>();
    private replaceOnCommit: boolean;

    public constructor(private readonly store: ClientStore) {
        this.next = { ...store.state };
        this.replaceOnCommit = store.state.headEventId === undefined;
    }

    public get state(): SyncSnapshot {
        return this.next;
    }

    public get files(): ClientStore["files"] {
        return this.store.files;
    }

    // The scan reads the committed path index before matching any moves.
    public cachedHash(
        path: string,
        { localId, fingerprint }: FileRevision
    ): string | undefined {
        const id = this.store.findDocumentId(path);

        if (
            id === undefined ||
            fingerprint === undefined ||
            this.next.inFlight?.[id]?.kind === "write"
        ) {
            return undefined;
        }

        const doc = this.next.docs[id];

        return doc?.path === path &&
            doc.discardedWriteHash === undefined &&
            doc.localId === localId &&
            doc.fingerprint === fingerprint
            ? doc.observedHash
            : undefined;
    }

    public reset(): void {
        this.next = createEmptySyncState(this.next.vaultKey);
        this.ids.clear();
        this.replaceOnCommit = true;
    }

    public setDoc(id: DocumentId, doc: DocState | undefined): void {
        this.next.docs = this.setRow(
            this.store.state.docs,
            this.next.docs,
            id,
            doc
        );
    }

    public setRemote(id: DocumentId, remote: RemoteDocMeta | undefined): void {
        this.next.remoteDocs = this.setRow(
            this.store.state.remoteDocs,
            this.next.remoteDocs,
            id,
            remote
        );
    }

    public setOperation(
        id: DocumentId,
        operation: PendingOperation | undefined
    ): void {
        this.next.inFlight = this.setRow(
            this.store.state.inFlight,
            this.next.inFlight ?? {},
            id,
            operation
        );
    }

    public requireFile(id: DocumentId): MaterializedFile {
        const doc = this.next.docs[id];
        if (doc?.observedHash === undefined) {
            throw new LocalChangesDuringReconciliation(doc?.path);
        }

        return observedFile(doc.path, doc.observedHash, doc);
    }

    // The file stays on disk. Only its server identity and history change.
    public fork(id: DocumentId): void {
        this.setDoc(crypto.randomUUID(), this.requireFile(id));
        this.setDoc(id, undefined);
        this.setOperation(id, undefined);
    }

    public setPendingStateTag(stateTag: string): void {
        this.next.pendingStateTag = stateTag;
    }

    public advance(headEventId: number, stateTag: string): void {
        this.next.headEventId = headEventId;
        this.next.stateTag = stateTag;
        delete this.next.pendingStateTag;
    }

    public async beginFile(
        id: DocumentId,
        operation: LocalOperation
    ): Promise<void> {
        const next = this.state;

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
                    this.setDoc(other, withoutFile(doc));
                }
            }

            if (operation.kind === "write") {
                this.setDoc(id, {
                    ...next.docs[id],
                    path: operation.path
                });
            }
        }

        this.setOperation(id, operation);
        await this.commit();
    }

    public async finishFile(
        id: DocumentId,
        doc: DocState | undefined
    ): Promise<void> {
        this.setDoc(id, doc);
        this.setOperation(id, undefined);
        await this.commit();
    }

    public async commit(): Promise<void> {
        const base = this.store.state;
        const snapshot = this.next;

        if (
            !this.replaceOnCommit &&
            this.ids.size === 0 &&
            snapshot.headEventId === base.headEventId &&
            snapshot.stateTag === base.stateTag &&
            snapshot.pendingStateTag === base.pendingStateTag
        ) {
            return;
        }

        for (const id of this.ids) {
            const doc = snapshot.docs[id];

            if (
                doc &&
                doc.path === undefined &&
                doc.basePath === undefined &&
                doc.unconfirmed === undefined &&
                !snapshot.remoteDocs[id] &&
                !snapshot.inFlight?.[id]
            ) {
                this.setDoc(id, undefined);
            }
        }

        if (!hasPendingOperations(snapshot.inFlight)) {
            delete snapshot.inFlight;
        }

        await this.store.saveSync(
            snapshot,
            this.replaceOnCommit ? undefined : this.ids
        );

        this.next = { ...snapshot };
        this.ids = new Set();
        this.replaceOnCommit = false;
    }

    private setRow<T>(
        base: Readonly<Record<DocumentId, T>> | undefined,
        table: Record<DocumentId, T>,
        id: DocumentId,
        value: T | undefined
    ): Record<DocumentId, T> {
        if (table[id] === value) {
            return table;
        }

        const rows = table === base ? { ...table } : table;
        this.ids.add(id);

        if (value === undefined) {
            Reflect.deleteProperty(rows, id);
        } else {
            rows[id] = structuredClone(value);
        }

        return rows;
    }
}
