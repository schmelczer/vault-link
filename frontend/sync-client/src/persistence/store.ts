import {
    type PathInput,
    type RelativePath,
    type DocumentId,
    documentKeys,
    parseRelativePath
} from "../domain";
import { getPathKey, isReservedPath } from "../utils/portable-path";
import { validateStoredState } from "./validate-state";
import type { Logger } from "../tracing/logger";
import { EventListeners } from "../utils/data-structures/event-listeners";
import { Lock } from "../utils/data-structures/locks";
import {
    createEmptySyncState,
    isSyncStateEmpty,
    type SyncState,
    type SyncSnapshot
} from "./state";
import {
    resolveSettings,
    getVaultKey,
    redactSettings,
    validateSettings,
    type SyncSettings
} from "./settings";

export interface StoredClient {
    settings?: Partial<SyncSettings>;
    sync?: SyncState;
}

// Replace the complete metadata value atomically.
export interface MetadataPersistenceProvider {
    // Protect an active configuration file stored inside the vault.
    readonly vaultRelativePath?: PathInput;

    load: () => Promise<StoredClient | undefined>;

    // Read tables by row or serialize as JSON. Large tables use copy-on-write proxies.
    // Incremental commits can name the only document IDs whose rows changed.
    save: (
        data: StoredClient,
        changedIds?: ReadonlySet<DocumentId>
    ) => Promise<void>;
}

/** Single serialized owner of settings and persisted sync state. */
export class ClientStore {
    public readonly onSyncStateChanged = new EventListeners<[]>();

    private readonly lock = new Lock();
    private readonly metadataKey: string | undefined;
    private currentSettings: SyncSettings;
    private syncState: SyncState;
    private owners: Map<RelativePath, DocumentId>;
    private uncertainSave = false;

    private constructor(
        stored: StoredClient,
        private readonly persistence: MetadataPersistenceProvider,
        private readonly logger?: Logger
    ) {
        const metadataPath = persistence.vaultRelativePath;
        this.metadataKey =
            metadataPath === undefined
                ? undefined
                : getPathKey(parseRelativePath(metadataPath));

        this.currentSettings = resolveSettings(stored.settings);

        logger?.debug(
            `Loaded settings: ${JSON.stringify(redactSettings(this.currentSettings), null, 2)}`
        );

        this.syncState = bindVault(
            this.currentSettings,
            structuredClone(stored.sync)
        );

        validateStoredState(this.syncState);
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

    public static async load(
        persistence: MetadataPersistenceProvider,
        logger?: Logger
    ): Promise<ClientStore> {
        const stored = (await persistence.load()) ?? {};
        return new ClientStore(stored, persistence, logger);
    }

    public settingsSnapshot(): SyncSettings {
        return { ...this.currentSettings };
    }

    public isMetadata(path: PathInput): boolean {
        if (isReservedPath(path)) {
            return true;
        }

        const file = this.metadataKey;
        if (file === undefined) {
            return false;
        }

        const candidate = getPathKey(path);

        return (
            candidate === file ||
            candidate.startsWith(file + ".") ||
            candidate.startsWith(file + "/")
        );
    }

    public containsMetadata(path: PathInput): boolean {
        return this.metadataKey?.startsWith(getPathKey(path) + "/") === true;
    }

    public findDocumentId(path: RelativePath): DocumentId | undefined {
        return this.owners.get(path);
    }

    // The client assembles and hands off the complete settings under its lifecycle lock.
    public async saveSettings(
        nextSettings: SyncSettings
    ): Promise<{ current: SyncSettings; previous: SyncSettings }> {
        return this.lock.withLock(async () => {
            const settings = this.storedSettings(nextSettings);
            validateSettings(settings);

            const previous = this.settingsSnapshot();
            const nextSync = bindVault(nextSettings, this.syncState);

            await this.persist({ settings, sync: nextSync });

            this.currentSettings = nextSettings;
            this.syncState = nextSync;

            this.logger?.debug(
                `Updated settings: ${JSON.stringify(redactSettings(nextSettings))}`
            );

            return { current: this.settingsSnapshot(), previous };
        });
    }

    public async saveSync(
        snapshot: SyncState,
        changedIds?: ReadonlySet<DocumentId>
    ): Promise<void> {
        await this.lock.withLock(async () => {
            const paths = indexPaths(snapshot, changedIds, this.owners);

            await this.persist(
                {
                    settings: this.storedSettings(),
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

    private async persist(
        data: StoredClient,
        changedIds?: ReadonlySet<DocumentId>
    ): Promise<void> {
        // A rejected save may already have committed rows from a discarded
        // draft. The next draft's changed IDs cannot describe those rows.
        const ids = this.uncertainSave ? undefined : changedIds;
        this.uncertainSave = true;

        await this.persistence.save(data, ids);
        this.uncertainSave = false;
    }

    private storedSettings(
        settings = this.currentSettings
    ): Partial<SyncSettings> {
        // Only an unconfigured client can save local preferences without a URL.
        if (
            this.currentSettings.remoteUri === "" &&
            settings.remoteUri === ""
        ) {
            const { remoteUri: _remoteUri, ...local } = settings;

            return local;
        }

        return settings;
    }
}

function indexPaths(
    snapshot: SyncSnapshot,
    ids?: ReadonlySet<DocumentId>,
    owners?: ReadonlyMap<RelativePath, DocumentId>
): Map<RelativePath, DocumentId> {
    const paths = new Map<RelativePath, DocumentId>();

    for (const id of ids ?? documentKeys(snapshot.docs)) {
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
