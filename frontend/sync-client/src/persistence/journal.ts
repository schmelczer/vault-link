import type {
    FileRevision,
    PublicationOutcome
} from "../file-operations/filesystem-operations";
import {
    type ContentHash,
    type PublicationId,
    type DocumentId,
    type RelativePath,
    type StateTag,
    type VaultUpdateId,
    parseDocumentId
} from "../domain";
import {
    createEmptySyncState,
    hasPendingOperations,
    observedFile,
    withFile,
    withoutFile,
    type LocalOperation,
    type DocState,
    type MaterializedFile,
    type PendingOperation,
    type RemoteDocMeta,
    type SyncSnapshot,
    type SyncState
} from "./state";
import { RowTables } from "./row-table";
import type { ClientStore } from "./store";
import { SyncError } from "../errors/errors";

const localTables = new RowTables<DocState>();
const remoteTables = new RowTables<RemoteDocMeta>();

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

    public isMetadata(path: RelativePath): boolean {
        return this.store.isMetadata(path);
    }

    // The scan reads the committed path index before matching any moves.
    public cachedHash(
        path: RelativePath,
        { localId, fingerprint, publicationId }: FileRevision
    ): ContentHash | undefined {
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
            doc.publicationId === publicationId &&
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
            doc,
            localTables
        );
    }

    public pruneDocument(id: DocumentId): void {
        const { docs, remoteDocs, inFlight } = this.next;
        const doc = docs[id];

        if (
            doc &&
            doc.path === undefined &&
            doc.basePath === undefined &&
            doc.unconfirmed === undefined &&
            !remoteDocs[id] &&
            !inFlight?.[id]
        ) {
            this.setDoc(id, undefined);
        }
    }

    public setRemote(id: DocumentId, remote: RemoteDocMeta | undefined): void {
        this.next.remoteDocs = this.setRow(
            this.store.state.remoteDocs,
            this.next.remoteDocs,
            id,
            remote,
            remoteTables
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

    public hasOwner(path: RelativePath): boolean {
        return this.store.findDocumentId(path) !== undefined;
    }

    public requireFile(id: DocumentId): MaterializedFile {
        const doc = this.next.docs[id];
        if (doc?.observedHash === undefined) {
            throw SyncError.localChange(doc?.path);
        }

        return observedFile(doc.path, doc.observedHash, doc);
    }

    // The file stays on disk. Only its server identity and history change.
    public fork(id: DocumentId): void {
        const generation = this.next.docs[id]?.changeGeneration;

        this.setDoc(parseDocumentId(crypto.randomUUID()), {
            ...this.requireFile(id),
            ...(generation !== undefined && { changeGeneration: generation })
        });
        this.setDoc(id, undefined);
        this.setOperation(id, undefined);
    }

    public setPendingStateTag(stateTag: StateTag): void {
        this.next.pendingStateTag = stateTag;
    }

    public advance(headEventId: VaultUpdateId, stateTag: StateTag): void {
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
                    throw SyncError.localChange(operation.path);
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

    public async recordPublication(
        id: DocumentId,
        publicationId: PublicationId,
        outcome?: PublicationOutcome
    ): Promise<void> {
        const operation = this.next.inFlight?.[id];
        if (operation?.kind !== "write") {
            throw new Error("Missing pending file write");
        }

        if (outcome === undefined) {
            this.setOperation(id, { ...operation, publicationId });
            return this.commit();
        }

        if (
            outcome === "verified" &&
            publicationId !== operation.publicationId
        ) {
            throw new Error("Mismatched publication acknowledgement");
        }

        // The adapter has already verified and flushed this copy. Commit its
        // actual base now. Even a subsequent in-place save can change its ID.
        const before = this.next.docs[id] ?? {};
        const download = outcome === "restored" ? undefined : operation;
        const hash = download?.resultHash ?? this.requireFile(id).observedHash;
        const file = observedFile(
            operation.path,
            hash,
            outcome === "verified" ? {} : { publicationId }
        );

        await this.finishFile(id, withFile(before, file, download));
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
            this.pruneDocument(id);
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
        value: T | undefined,
        tables?: RowTables<T>
    ): Record<DocumentId, T> {
        if (table[id] === value) {
            return table;
        }

        let rows = table;

        if (table === base) {
            rows = tables ? tables.fork(table) : { ...table };
        }

        this.ids.add(id);

        if (value === undefined) {
            Reflect.deleteProperty(rows, id);
        } else {
            rows[id] = structuredClone(value);
        }

        return rows;
    }
}
