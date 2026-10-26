import type { StoredDatabase } from "./database";
import type { SyncSettings } from "./settings";
import type { LocalEvent } from "../sync-operations/local-events";

export type StoredClient = Partial<{
    settings: Partial<SyncSettings>;
    database: StoredDatabase;
    localChanges: LocalEvent[];  // host-reported local events
    localChangesVaultKey: string;
    historyCheckpoint: { vaultKey: string; checkpoint?: string };
}>;

// Replace the complete metadata value atomically.
export interface MetadataPersistenceProvider {
    load: () => Promise<StoredClient | undefined>;
    save: (data: StoredClient) => Promise<void>;
}
