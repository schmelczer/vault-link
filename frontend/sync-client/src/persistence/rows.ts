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
    if (
        !isRecord(header) ||
        "docs" in header ||
        "remoteDocs" in header ||
        "inFlight" in header
    ) {
        throw new Error("Invalid vault checkpoint header");
    }

    validateCounts(header.counts);
    validateCheckpointFields(header);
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

// Only replay into freshly loaded tables. Committed client snapshots are immutable.
export function replayCheckpoint(
    header: unknown,
    rows: readonly unknown[],
    previous?: SyncState,
    index?: CheckpointIndex
): SyncState {
    validateCheckpointHeader(header);

    const { counts, ...fields } = header;
    const docs = previous?.docs ?? {};
    const remoteDocs = previous?.remoteDocs ?? {};
    const inFlight = previous?.inFlight ?? {};
    const seen = new Set<DocumentId>();

    for (const row of rows) {
        validateRow(row);

        const { id, doc, remote, operation } = row;
        if (seen.has(id)) {
            throw new Error("Duplicate checkpoint row");
        }

        seen.add(id);
        replace(docs, id, doc);
        replace(remoteDocs, id, remote);
        replace(inFlight, id, operation);
        index?.update(row);
    }

    const state = {
        ...fields,
        docs,
        remoteDocs,
        ...(Object.keys(inFlight).length > 0 && { inFlight })
    };
    checkCheckpointCounts(state, counts, index?.counts);

    return state;
}

// Remember membership, not row references. A host can reuse the same table
// across saves. Recounting all documents per receipt would be quadratic.
export class CheckpointIndex {
    private readonly membership = new Map<DocumentId, number>();
    private readonly totals: CheckpointCounts = {
        docs: 0,
        remoteDocs: 0,
        inFlight: 0
    };

    public constructor(state?: SyncState) {
        if (state) {
            for (const row of checkpointRows(state)) {
                this.update(row);
            }
        }
    }

    public get counts(): CheckpointCounts {
        return { ...this.totals };
    }

    public update({ id, doc, remote, operation }: CheckpointRow): void {
        const before = this.membership.get(id) ?? 0;
        const next = (doc ? 1 : 0) | (remote ? 2 : 0) | (operation ? 4 : 0);

        if (before === next) {
            return;
        }

        this.totals.docs += (next & 1) - (before & 1);
        this.totals.remoteDocs += ((next >> 1) & 1) - ((before >> 1) & 1);
        this.totals.inFlight += (next >> 2) - (before >> 2);

        if (next === 0) {
            this.membership.delete(id);
        } else {
            this.membership.set(id, next);
        }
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

// A missing remote row can be fetched again. A missing local row or
// receipt loses user intent, so never let sync overwrite that evidence.
function checkCheckpointCounts(
    state: SyncState,
    expected: CheckpointCounts,
    actual: CheckpointCounts = checkpointHeader(state).counts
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

function allIds(state: SyncState, previous?: SyncState): Set<DocumentId> {
    const ids = new Set<DocumentId>();

    for (const snapshot of [state, previous]) {
        if (!snapshot) {
            continue;
        }

        for (const table of [
            snapshot.docs,
            snapshot.remoteDocs,
            snapshot.inFlight
        ]) {
            for (const id of Object.keys(table ?? {})) {
                validateCheckpointId(id);
                ids.add(id);
            }
        }
    }

    return ids;
}

function replace<T>(
    table: Record<DocumentId, T>,
    id: DocumentId,
    value?: T
): void {
    if (value === undefined) {
        Reflect.deleteProperty(table, id);
    } else {
        table[id] = value;
    }
}
