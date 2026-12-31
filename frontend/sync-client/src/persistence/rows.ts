import { type DocumentIdInput, isDocumentId, type DocumentId } from "../domain";
import type { SyncState } from "./state";
import {
    isRecord,
    validateCheckpointFields,
    validateDoc,
    validateOperation,
    validateRemote
} from "./validate-state";

export interface CheckpointCounts {
    docs: number;
    remoteDocs: number;
    inFlight: number;
}

type Header = Omit<SyncState, keyof CheckpointCounts> & {
    counts: CheckpointCounts;
};

// A changed ID replaces all three entries together. An absent field removes
// the corresponding entry, including a receipt cleared by an acknowledgement.
export interface CheckpointRow {
    id: DocumentId;
    doc?: SyncState["docs"][DocumentId];
    remote?: SyncState["remoteDocs"][DocumentId];
    operation?: NonNullable<SyncState["inFlight"]>[DocumentId];
}

export function checkpointHeader(
    { docs, remoteDocs, inFlight, ...fields }: SyncState,
    counts?: CheckpointCounts
): Header {
    return {
        ...fields,
        counts: counts ?? {
            docs: Object.keys(docs).length,
            remoteDocs: Object.keys(remoteDocs).length,
            inFlight: Object.keys(inFlight ?? {}).length
        }
    };
}

export function validateCheckpointHeader(
    header: unknown
): asserts header is Header {
    validateCheckpointFields(header);

    if (
        Object.keys(header).some(
            (field) =>
                ![
                    "vaultKey",
                    "stateTag",
                    "headEventId",
                    "pendingStateTag",
                    "counts"
                ].includes(field)
        )
    ) {
        throw new Error("Invalid vault checkpoint header");
    }

    validateCounts("counts" in header ? header.counts : undefined);
}

export function validateCheckpointId(id: unknown): asserts id is DocumentId {
    if (!isDocumentId(id)) {
        throw new Error("Invalid checkpoint document ID");
    }
}

export function* checkpointRows(
    state: SyncState,
    changedIds?: ReadonlySet<DocumentIdInput>,
    previous?: SyncState
): Generator<CheckpointRow> {
    const ids = changedIds ?? allIds(state, previous);

    for (const id of ids) {
        validateCheckpointId(id);

        const doc = state.docs[id];
        const remote = state.remoteDocs[id];
        const operation = state.inFlight?.[id];

        yield {
            id,
            ...(doc && { doc }),
            ...(remote && { remote }),
            ...(operation && { operation })
        };
    }
}

// A missing remote row can be fetched again. A missing local row or
// receipt loses user intent, so never let sync overwrite that evidence.
export function checkCheckpointCounts(
    state: SyncState,
    expected: CheckpointCounts,
    actual: CheckpointCounts
): void {
    if (
        actual.docs !== expected.docs ||
        actual.inFlight !== expected.inFlight
    ) {
        throw new Error("Incomplete local document or operation checkpoint");
    }

    if (actual.remoteDocs > expected.remoteDocs) {
        throw new Error("Unexpected remote checkpoint rows");
    }

    if (
        actual.remoteDocs < expected.remoteDocs &&
        state.stateTag !== undefined
    ) {
        state.pendingStateTag ??= state.stateTag;
    }
}

// A host can edit the same table between saves. Track membership separately
// so updating a receipt never requires recounting the whole vault.
export class CheckpointIndex {
    private readonly docs = new Set<DocumentId>();
    private readonly remoteDocs = new Set<DocumentId>();
    private readonly inFlight = new Set<DocumentId>();

    public get counts(): CheckpointCounts {
        return {
            docs: this.docs.size,
            remoteDocs: this.remoteDocs.size,
            inFlight: this.inFlight.size
        };
    }

    public update({ id, doc, remote, operation }: CheckpointRow): void {
        setMembership(this.docs, id, doc);
        setMembership(this.remoteDocs, id, remote);
        setMembership(this.inFlight, id, operation);
    }
}

export function readCheckpoint(
    header: unknown,
    rows: readonly unknown[]
): { sync: SyncState; index: CheckpointIndex } {
    validateCheckpointHeader(header);

    const { counts, ...fields } = header;
    const sync: SyncState = { ...fields, docs: {}, remoteDocs: {} };
    const index = new CheckpointIndex();
    const seen = new Set<DocumentId>();

    for (const row of rows) {
        validateRow(row);

        const { id, doc, remote, operation } = row;
        if (seen.has(id)) {
            throw new Error("Duplicate checkpoint row");
        }

        seen.add(id);
        index.update(row);

        if (doc) {
            sync.docs[id] = doc;
        }

        if (remote) {
            sync.remoteDocs[id] = remote;
        }

        if (operation) {
            (sync.inFlight ??= {})[id] = operation;
        }
    }

    checkCheckpointCounts(sync, counts, index.counts);

    return { sync, index };
}

function setMembership(
    ids: Set<DocumentId>,
    id: DocumentId,
    row: object | undefined
): void {
    if (row) {
        ids.add(id);
    } else {
        ids.delete(id);
    }
}

function validateCounts(value: unknown): asserts value is CheckpointCounts {
    if (
        !isRecord(value) ||
        ![value.docs, value.remoteDocs, value.inFlight].every(
            (n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0
        )
    ) {
        throw new Error("Invalid or missing checkpoint row counts");
    }
}

function validateRow(row: unknown): asserts row is CheckpointRow {
    if (
        !isRecord(row) ||
        Object.keys(row).some(
            (key) => !["id", "remote", "doc", "operation"].includes(key)
        )
    ) {
        throw new Error("Invalid vault checkpoint row");
    }

    validateCheckpointId(row.id);

    if (row.doc !== undefined) {
        validateDoc(row.doc);
    }

    if (row.remote !== undefined) {
        validateRemote(row.remote);
    }

    if (row.operation !== undefined) {
        validateOperation(row.operation);
    }
}

function allIds(state: SyncState, previous?: SyncState): Set<DocumentIdInput> {
    const ids = new Set<DocumentIdInput>();

    const snapshots = previous ? [state, previous] : [state];
    for (const { docs, remoteDocs, inFlight } of snapshots) {
        for (const table of [docs, remoteDocs, inFlight ?? {}]) {
            for (const id of Object.keys(table)) {
                ids.add(id);
            }
        }
    }

    return ids;
}
