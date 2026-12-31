import type { DocumentId } from "../domain";
import {
    checkCheckpointCounts,
    checkpointHeader,
    checkpointRows,
    validateCheckpointHeader,
    validateCheckpointId,
    type CheckpointCounts
} from "./rows";
import type { SyncState } from "./state";
import type { MetadataPersistenceProvider, StoredClient } from "./store";
import {
    validateDoc,
    validateOperation,
    validateRemote
} from "./validate-state";

interface TableWriter {
    put: (region: string, id: string, value: string) => void;
    delete: (region: string, id: string) => void;
    afterDocument?: () => void;
}

export interface MetadataTable {
    /** Stream region, id and value columns in unique (region, id) key order. */
    read: () => Iterable<Record<string, unknown>>;

    /** Run update once inside a transaction and resolve only after commit. */
    write: (update: (writer: TableWriter) => void) => void | Promise<void>;

    /** Optionally skip writes of structurally equal records across full saves. */
    equals?: (left: object, right: object) => boolean;
}

interface SavedTable {
    sync: SyncState | undefined;
    counts: CheckpointCounts;
}

/**
 * Persist immutable sync snapshots in a partitioned JSON table.
 * The host loads and saves settings separately.
 */
export function tablePersistence(
    table: MetadataTable
): MetadataPersistenceProvider {
    const equals = table.equals ?? Object.is;
    let committed: SavedTable | undefined = undefined;

    return {
        load: async (): Promise<StoredClient> => {
            committed = undefined;
            committed = readTable(table);

            return committed.sync ? { sync: committed.sync } : {};
        },

        save: async ({ sync }, changedIds): Promise<void> => {
            if (!sync) {
                throw new Error("Missing vault sync state");
            }

            // A failed commit may have reached disk. Validate the durable
            // rows again and reconcile the entire table on the next save.
            const ids = committed?.sync ? changedIds : undefined;
            const { sync: previous, counts } = committed ?? readTable(table);
            committed = undefined;

            await table.write((writer) => {
                function update(
                    region: keyof CheckpointCounts,
                    id: DocumentId,
                    value: object | undefined
                ): void {
                    const before = previous?.[region]?.[id];

                    if (before === undefined && value === undefined) {
                        return;
                    }

                    if (value === undefined) {
                        writer.delete(region, id);
                        counts[region]--;
                    } else if (before === undefined) {
                        writer.put(region, id, JSON.stringify(value));
                        counts[region]++;
                    } else if (!equals(value, before)) {
                        writer.put(region, id, JSON.stringify(value));
                    }
                }

                for (const row of checkpointRows(sync, ids, previous)) {
                    update("docs", row.id, row.doc);
                    writer.afterDocument?.();
                    update("remoteDocs", row.id, row.remote);
                    update("inFlight", row.id, row.operation);
                }

                writer.put(
                    "checkpoint",
                    "",
                    JSON.stringify(checkpointHeader(sync, counts))
                );
            });

            committed = { sync, counts };
        }
    };
}

function readTable(table: MetadataTable): SavedTable {
    const actual: CheckpointCounts = { docs: 0, remoteDocs: 0, inFlight: 0 };
    let sync: SyncState | undefined = undefined;
    let expected: CheckpointCounts | undefined = undefined;

    for (const { region, id, value } of table.read()) {
        if (!sync) {
            if (
                region !== "checkpoint" ||
                id !== "" ||
                typeof value !== "string"
            ) {
                throw new Error("Missing vault checkpoint header");
            }

            const header: unknown = JSON.parse(value);
            validateCheckpointHeader(header);

            const { counts, ...fields } = header;
            expected = counts;
            sync = { ...fields, docs: {}, remoteDocs: {} };
            continue;
        }

        if (
            (region !== "docs" &&
                region !== "remoteDocs" &&
                region !== "inFlight") ||
            typeof value !== "string"
        ) {
            throw new Error("Invalid vault checkpoint row");
        }

        validateCheckpointId(id);
        if (sync[region]?.[id] !== undefined) {
            throw new Error("Duplicate checkpoint row");
        }

        actual[region]++;
        const row: unknown = JSON.parse(value);
        if (region === "inFlight") {
            validateOperation(row);
            (sync.inFlight ??= {})[id] = row;
        } else if (region === "docs") {
            validateDoc(row);
            sync.docs[id] = row;
        } else {
            validateRemote(row);
            sync.remoteDocs[id] = row;
        }
    }

    if (sync && expected) {
        checkCheckpointCounts(sync, expected, actual);
    }

    return { sync, counts: actual };
}
