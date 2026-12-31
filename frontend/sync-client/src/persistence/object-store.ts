import {
    checkpointHeader,
    CheckpointIndex,
    checkpointRows,
    readCheckpoint
} from "./rows";
import type { MetadataPersistenceProvider, StoredClient } from "./store";
import { isRecord, validateStoredSettings } from "./validate-state";

interface DocumentRows {
    clear: () => void;
    put: (row: { id: string }) => void;
    delete: (id: string) => void;
}

export interface MetadataObjectStore {
    /** Read the metadata and all document records from one snapshot. */
    read: () => Promise<{ metadata: unknown; rows: readonly unknown[] }>;

    /**
     * Call update once and store its return value as the metadata record
     * in the same transaction as the row changes. Resolve after commit.
     */
    write: (update: (rows: DocumentRows) => object) => Promise<void>;
}

/** Persist settings and sync state as opaque records keyed by document ID. */
export function objectStorePersistence(
    database: MetadataObjectStore
): MetadataPersistenceProvider {
    // Only a successfully loaded or committed checkpoint can accept deltas.
    let committed: CheckpointIndex | "empty" | undefined = undefined;

    async function load(): Promise<StoredClient> {
        committed = undefined;

        const { metadata, rows } = await database.read();
        const stored = readMetadata(metadata);
        const client: StoredClient =
            stored.settings === undefined ? {} : { settings: stored.settings };

        if ("checkpoint" in stored) {
            const { sync, index } = readCheckpoint(stored.checkpoint, rows);
            client.sync = sync;
            committed = index;
        } else if (rows.length) {
            throw new Error("Missing sync checkpoint header");
        } else {
            committed = "empty";
        }

        return client;
    }

    return {
        load,
        save: async ({ sync, ...metadata }, changedIds): Promise<void> => {
            // Validate unknown storage before replacing anything. A delta
            // only applies to the state the caller successfully loaded.
            const index =
                committed instanceof CheckpointIndex ? committed : undefined;
            const ids = index && sync ? changedIds : undefined;

            if (committed === undefined) {
                await load();
            }

            // A rejected transaction invalidates the tentative index.
            const next = ids && index ? index : new CheckpointIndex();
            committed = undefined;

            await database.write((rows) => {
                if (!ids) {
                    rows.clear();
                }

                if (!sync) {
                    return metadata;
                }

                for (const row of checkpointRows(sync, ids)) {
                    next.update(row);

                    if (row.doc || row.remote || row.operation) {
                        rows.put(row);
                    } else {
                        rows.delete(row.id);
                    }
                }

                return {
                    ...metadata,
                    checkpoint: checkpointHeader(sync, next.counts)
                };
            });

            committed = sync ? next : "empty";
        }
    };
}

function readMetadata(value: unknown): Pick<StoredClient, "settings"> & {
    checkpoint?: unknown;
} {
    if (value === undefined) {
        return {};
    }

    // Treating an unknown format as an empty vault could erase pending work.
    if (
        !isRecord(value) ||
        Object.keys(value).some(
            (key) => key !== "settings" && key !== "checkpoint"
        ) ||
        ("checkpoint" in value && !isRecord(value.checkpoint))
    ) {
        throw new Error("Unsupported sync checkpoint format");
    }

    validateStoredSettings(value.settings);
    return value;
}
