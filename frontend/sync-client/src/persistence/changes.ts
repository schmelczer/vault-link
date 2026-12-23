import {
    hasPendingOperations,
    type DocState,
    type DocumentId,
    type PendingOperation,
    type RemoteDocMeta,
    type SyncSnapshot,
    type SyncState
} from "./state";

// The sync loop is the sole writer. Copy a table only on its first change
// since the last commit. Published rows and earlier snapshots stay immutable.
export class SyncChanges {
    private next: SyncState;
    private ids = new Set<DocumentId>();

    public constructor(
        private base: SyncSnapshot,
        private replace = false
    ) {
        this.next = { ...base };
    }

    public get state(): SyncSnapshot {
        return this.next;
    }

    public setDoc(id: DocumentId, doc: DocState | undefined): void {
        this.next.docs = this.setRow(this.base.docs, this.next.docs, id, doc);
    }

    public setRemote(id: DocumentId, remote: RemoteDocMeta | undefined): void {
        this.next.remoteDocs = this.setRow(
            this.base.remoteDocs,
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
            this.base.inFlight,
            this.next.inFlight ?? {},
            id,
            operation
        );
    }

    public fork(id: DocumentId, path: string, observedHash: string): void {
        this.setDoc(crypto.randomUUID(), { path, observedHash });
        this.setDoc(id, undefined);
        this.setOperation(id, undefined);
    }

    public pending(stateTag: string): void {
        this.next.pendingStateTag = stateTag;
    }

    public advance(headEventId: number, stateTag: string): void {
        this.next.headEventId = headEventId;
        this.next.stateTag = stateTag;
        delete this.next.pendingStateTag;
    }

    public take():
        | { snapshot: SyncState; changedIds?: ReadonlySet<DocumentId> }
        | undefined {
        const snapshot = this.next;

        if (
            !this.replace &&
            this.ids.size === 0 &&
            snapshot.headEventId === this.base.headEventId &&
            snapshot.stateTag === this.base.stateTag &&
            snapshot.pendingStateTag === this.base.pendingStateTag
        ) {
            return undefined;
        }

        for (const id of this.ids) {
            const doc = snapshot.docs[id];

            if (
                doc &&
                doc.path === undefined &&
                doc.basePath === undefined &&
                !snapshot.remoteDocs[id] &&
                !snapshot.inFlight?.[id]
            ) {
                this.setDoc(id, undefined);
            }
        }

        if (!hasPendingOperations(snapshot.inFlight)) {
            delete snapshot.inFlight;
        }

        const result = this.replace
            ? { snapshot }
            : { snapshot, changedIds: this.ids };
        this.base = snapshot;
        this.next = { ...snapshot };
        this.ids = new Set();
        this.replace = false;

        return result;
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
