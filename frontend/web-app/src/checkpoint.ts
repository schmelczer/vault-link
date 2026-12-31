import { unwrap, type IDBPDatabase } from "idb";
import {
    checkpointHeader,
    checkpointRows,
    replayCheckpoint,
    type MetadataPersistenceProvider,
    type StoredClient
} from "sync-client";
import type { Schema } from "./vault-database";

export interface ClientRecord extends Pick<StoredClient, "settings"> {
    checkpoint?: ReturnType<typeof checkpointHeader>;
}

export function indexedPersistence(
    db: IDBPDatabase<Schema>
): MetadataPersistenceProvider {
    let incremental: boolean | undefined = undefined;

    const persistence: MetadataPersistenceProvider = {
        load: async (): Promise<StoredClient> => {
            incremental = undefined;

            const tx = db.transaction(["client", "syncRows"]);
            const [stored, rows] = await Promise.all([
                tx.objectStore("client").get("metadata"),
                tx.objectStore("syncRows").getAll(),
                tx.done
            ]);

            assertSupportedRecord(stored);

            // IndexedDB enforces capacity for this vault.
            const settings = { ...stored?.settings, maxFileSizeMB: Infinity };
            if (stored?.checkpoint) {
                const sync = replayCheckpoint(stored.checkpoint, rows);
                incremental = true;

                return { settings, sync };
            }

            if (rows.length) {
                throw new Error("Missing sync checkpoint header");
            }

            incremental = false;
            return { settings };
        },

        save: async ({ sync, ...data }, changedIds): Promise<void> => {
            // A save before the first successful load must validate the
            // existing checkpoint and replace the complete set of rows.
            const ids = incremental === true && sync ? changedIds : undefined;
            if (incremental === undefined) {
                await persistence.load();
            }

            const tx = db.transaction(["client", "syncRows"], "readwrite", {
                durability: "strict"
            });
            const native = unwrap(tx);
            const rows = native.objectStore("syncRows");

            try {
                if (!ids) {
                    rows.clear();
                }

                const record: ClientRecord = sync
                    ? { ...data, checkpoint: checkpointHeader(sync) }
                    : data;
                native.objectStore("client").put(record, "metadata");

                if (sync) {
                    for (const row of checkpointRows(sync, ids)) {
                        if (row.doc || row.remote || row.operation) {
                            rows.put(row);
                        } else {
                            rows.delete(row.id);
                        }
                    }
                }
            } catch (error) {
                // Synchronous errors such as DataCloneError leave earlier requests queued.
                tx.abort();
                await tx.done.catch(() => undefined);

                throw error;
            }

            await tx.done;
            incremental = sync !== undefined;
        }
    };

    return persistence;
}

function assertSupportedRecord(record: unknown): void {
    if (record === undefined) {
        return;
    }

    // Treating an unfamiliar checkpoint as a new vault would erase pending
    // operations on the next save, including unconfirmed deletions.
    if (
        record === null ||
        typeof record !== "object" ||
        Object.keys(record).some(
            (key) => key !== "settings" && key !== "checkpoint"
        ) ||
        ("checkpoint" in record &&
            (typeof record.checkpoint !== "object" ||
                record.checkpoint === null))
    ) {
        throw new Error("Unsupported sync checkpoint format");
    }
}
