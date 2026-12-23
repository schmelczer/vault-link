import type { Logger } from "../tracing/logger";
import { EventListeners } from "../utils/data-structures/event-listeners";
import { Lock } from "../utils/data-structures/locks";
import {
    createEmptySyncState,
    isSyncStateEmpty,
    type DocumentId,
    type RelativePath,
    type SyncState,
    type SyncSnapshot
} from "./state";
import {
    FilePolicy,
    resolveSettings,
    getVaultKey,
    redactSettings,
    type SyncSettings
} from "./settings";
import type { SyncChanges } from "./changes";

export interface StoredClient {
    settings?: Partial<SyncSettings>;
    sync?: SyncState;
}

// Replace the complete metadata value atomically.
export interface MetadataPersistenceProvider {
    // Also protect metadata in a host-specific installation directory.
    readonly vaultRelativePath?: RelativePath;
    load: () => Promise<StoredClient | undefined>;

    // Incremental commits can name the only document IDs whose rows changed.
    save: (
        data: StoredClient,
        changedIds?: ReadonlySet<DocumentId>
    ) => Promise<void>;
}

/** Single serialized owner of settings, ignore/size policy, and persisted sync state. */
export class ClientStore {
    public readonly onSyncStateChanged = new EventListeners<[]>();

    private readonly lock = new Lock();
    private currentSettings: SyncSettings;
    private policy: FilePolicy;
    private syncState: SyncState;
    private owners: Map<RelativePath, DocumentId>;

    private constructor(
        stored: StoredClient,
        private readonly persistence: MetadataPersistenceProvider,
        private readonly logger?: Logger
    ) {
        this.currentSettings = resolveSettings(stored.settings);
        this.policy = new FilePolicy(
            this.currentSettings,
            persistence.vaultRelativePath,
            logger
        );

        logger?.debug(
            `Loaded settings: ${JSON.stringify(redactSettings(this.currentSettings), null, 2)}`
        );

        this.syncState = bindVault(
            this.currentSettings,
            structuredClone(stored.sync)
        );
        this.owners = indexPaths(this.syncState);
    }

    public get state(): SyncSnapshot {
        return this.syncState;
    }

    public get settings(): Readonly<SyncSettings> {
        return this.currentSettings;
    }

    public get documentCount(): number {
        return this.owners.size;
    }

    public get files(): FilePolicy {
        return this.policy;
    }

    public static async load(
        persistence: MetadataPersistenceProvider,
        logger?: Logger
    ): Promise<ClientStore> {
        const stored = (await persistence.load()) ?? {};
        return new ClientStore(stored, persistence, logger);
    }

    public settingsSnapshot(): SyncSettings {
        return {
            ...this.currentSettings,
            ignorePatterns: [...this.currentSettings.ignorePatterns]
        };
    }

    public findDocumentId(path: RelativePath): DocumentId | undefined {
        return this.owners.get(path);
    }

    // The client assembles and hands off the complete settings under its lifecycle lock.
    public async saveSettings(
        nextSettings: SyncSettings
    ): Promise<{ current: SyncSettings; previous: SyncSettings }> {
        return this.lock.withLock(async () => {
            const previous = this.settingsSnapshot();
            const nextSync = bindVault(nextSettings, this.syncState);

            await this.persistence.save({
                settings: nextSettings,
                sync: nextSync
            });

            this.currentSettings = nextSettings;
            this.syncState = nextSync;

            this.policy = new FilePolicy(
                nextSettings,
                this.persistence.vaultRelativePath,
                this.logger
            );

            this.logger?.debug(
                `Updated settings: ${JSON.stringify(redactSettings(nextSettings))}`
            );

            return { current: this.settingsSnapshot(), previous };
        });
    }

    public async commitSync(changes: SyncChanges): Promise<void> {
        const update = changes.take();

        if (!update) {
            return;
        }

        const { snapshot, changedIds } = update;

        await this.lock.withLock(async () => {
            const paths = indexPaths(snapshot, changedIds, this.owners);

            await this.persistence.save(
                {
                    settings: this.currentSettings,
                    sync: snapshot
                },
                changedIds
            );

            // Remove old names before adding new ones so swaps stay atomic.
            if (changedIds) {
                for (const id of changedIds) {
                    const path = this.syncState.docs[id]?.path;

                    if (path !== undefined) {
                        this.owners.delete(path);
                    }
                }

                for (const [path, id] of paths) {
                    this.owners.set(path, id);
                }
            } else {
                this.owners = paths;
            }

            this.syncState = snapshot;
        });

        this.onSyncStateChanged.trigger();
    }
}

function indexPaths(
    snapshot: SyncSnapshot,
    ids?: ReadonlySet<DocumentId>,
    owners?: ReadonlyMap<RelativePath, DocumentId>
): Map<RelativePath, DocumentId> {
    const paths = new Map<RelativePath, DocumentId>();

    for (const id of ids ?? Object.keys(snapshot.docs)) {
        const path = snapshot.docs[id]?.path;

        if (path === undefined) {
            continue;
        }

        const owner = owners?.get(path);
        if (
            paths.has(path) ||
            (owner !== undefined &&
                owner !== id &&
                snapshot.docs[owner]?.path === path)
        ) {
            throw new Error("Multiple documents claim " + path);
        }

        paths.set(path, id);
    }

    return paths;
}

function bindVault(
    settings: SyncSettings,
    state: SyncState | undefined
): SyncState {
    const vaultKey = getVaultKey(settings);

    if (state === undefined) {
        return createEmptySyncState(vaultKey);
    }

    if (state.vaultKey === vaultKey) {
        return state;
    }

    if (!isSyncStateEmpty(state)) {
        throw new Error(
            "Incompatible vault identity. Preserve it for recovery and initialize a separate state store."
        );
    }

    return { ...state, vaultKey };
}
