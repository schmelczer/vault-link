import { unwrap, type IDBPDatabase } from "idb";
import {
    objectStorePersistence,
    type MetadataPersistenceProvider
} from "sync-client/persistence";
import type { Schema } from "./vault-database";

export function indexedPersistence(
    db: IDBPDatabase<Schema>
): MetadataPersistenceProvider {
    return objectStorePersistence({
        read: async () => {
            const tx = db.transaction(["client", "syncRows"]);
            const [metadata, rows] = await Promise.all([
                tx.objectStore("client").get("metadata"),
                tx.objectStore("syncRows").getAll(),
                tx.done
            ]);

            return { metadata, rows };
        },

        write: async (update) => {
            const tx = db.transaction(["client", "syncRows"], "readwrite", {
                durability: "strict"
            });
            const native = unwrap(tx);

            try {
                const metadata = update(native.objectStore("syncRows"));
                native.objectStore("client").put(metadata, "metadata");
            } catch (error) {
                // Synchronous errors such as DataCloneError leave earlier requests queued.
                tx.abort();
                await tx.done.catch(() => undefined);

                throw error;
            }

            await tx.done;
        }
    });
}
