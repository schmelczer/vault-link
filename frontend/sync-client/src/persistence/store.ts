import { makeRe } from "minimatch";
import type { PushContent } from "../services/types/PushContent";
import type { Logger } from "../tracing/logger";
import { isInternalPath } from "../utils/portable-path";
import { Lock } from "../utils/data-structures/locks";

export type VaultUpdateId = number;
export type DocumentId = string;
export type RelativePath = string;

export interface SyncSettings {
    remoteUri: string;
    token: string;
    vaultName: string;
    isSyncEnabled: boolean;
    maxFileSizeMB: number;
    ignorePatterns: string[];
    webSocketRetryIntervalMs: number;
    // Maximum size of a remote diff base fetched for an upload.
    diffCacheSizeMB: number;
    requestTimeoutMs: number;
    networkRetryIntervalMs: number;
    syncIntervalMs?: number | undefined;
}

export const DEFAULT_SETTINGS: SyncSettings = {
    remoteUri: "",
    token: "",
    vaultName: "default",
    isSyncEnabled: false,
    maxFileSizeMB: 10,
    ignorePatterns: [],
    webSocketRetryIntervalMs: 3500,
    diffCacheSizeMB: 4,
    requestTimeoutMs: 30_000,
    networkRetryIntervalMs: 1000,
    syncIntervalMs: undefined
};

export interface RemoteDocMeta {
    path: RelativePath;
    version: VaultUpdateId;
    contentVersion: VaultUpdateId;
    contentSize: number;
}

export interface ContentBase {
    version: VaultUpdateId;
    hash: string;
}

export interface DocState {
    // Incorporated server path base (frozen while excluded so un-ignoring preserves 3-way merge).
    basePath?: RelativePath;

    // Last incorporated or acknowledged server document version (CAS parentVersionId).
    baseVersion?: VaultUpdateId;

    // Local namespace path (present for materialized files and unmaterialized remote docs; absent if locally deleted).
    path?: RelativePath;

    // Last observed SHA-256 hash on disk; undefined means unmaterialized; "" means awaiting hash.
    observedHash?: string;

    // Adapter-provided stat fingerprint captured before reading `observedHash`,
    // allowing subsequent scans and cold restarts to skip re-reading unchanged files.
    fingerprint?: string;

    // Last incorporated or acknowledged server content version and SHA-256 hash.
    baseContent?: ContentBase;

    // Saved only before a true conflicting 3-way text merge so an interrupted commit need not merge twice.
    pendingMerge?: {
        base: ContentBase;
        baseVersion?: VaultUpdateId;
        resultHash: string;
    };
}

export interface InFlightDoc {
    requestId: string;
    parentVersion: VaultUpdateId | null;
    path: RelativePath | null;
    hash?: string;
    payloadType?: PushContent["type"];
}

export interface SyncState {
    readonly vaultKey: string;
    headEventId?: VaultUpdateId;
    stateTag?: string;
    remoteDocs: Record<DocumentId, RemoteDocMeta>;
    docs: Record<DocumentId, DocState>;
    inFlight?: Record<DocumentId, InFlightDoc>;
}

export interface StoredClient {
    settings?: Partial<SyncSettings>;
    sync?: SyncState;
}

// Replace the complete metadata value atomically.
export interface MetadataPersistenceProvider {
    load: () => Promise<StoredClient | undefined>;
    save: (data: StoredClient) => Promise<void>;
}

export function resolveSettings(
    partial: Partial<SyncSettings> | undefined
): SyncSettings {
    return {
        ...DEFAULT_SETTINGS,
        ...structuredClone(partial ?? {})
    };
}

export function getVaultKey(
    settings: Partial<SyncSettings> | undefined
): string {
    const resolved = { ...DEFAULT_SETTINGS, ...settings };
    return JSON.stringify([
        resolved.remoteUri.replace(/\/$/u, ""),
        resolved.vaultName
    ]);
}

export function redactSettings(value: Partial<SyncSettings>): object {
    return {
        ...value,
        ...(value.token === undefined ? {} : { token: "[REDACTED]" })
    };
}

export function compileIgnorePatterns(
    globs: readonly string[],
    logger?: Logger
): RegExp[] {
    return (
        globs
            .map((pattern) => {
                const result = makeRe(pattern, { dot: true });
                if (result === false) {
                    logger?.warn(
                        `Failed to parse ${pattern}' as a glob pattern, skipping it`
                    );
                }

                return result;
            })
            // eslint-disable-next-line no-restricted-syntax -- Filtering out false values, not removing a specific item
            .filter((pattern) => pattern !== false)
    );
}

export function createEmptySyncState(vaultKey: string): SyncState {
    return {
        vaultKey,
        remoteDocs: {},
        docs: {}
    };
}

export function hasInFlightUploads(
    inFlight: Readonly<Record<DocumentId, InFlightDoc>> | undefined
): boolean {
    return inFlight !== undefined && Object.keys(inFlight).length > 0;
}

export function isSyncStateEmpty(state: Readonly<SyncState>): boolean {
    return (
        state.headEventId === undefined &&
        !hasInFlightUploads(state.inFlight) &&
        Object.keys(state.docs).length === 0
    );
}

export function pruneDeadDocuments(state: SyncState): void {
    for (const [id, doc] of Object.entries(state.docs)) {
        if (
            doc.path === undefined &&
            doc.basePath === undefined &&
            state.remoteDocs[id] === undefined &&
            state.inFlight?.[id] === undefined
        ) {
            Reflect.deleteProperty(state.docs, id);
        }
    }
}

/** Single serialized owner of settings, ignore/size policy, and persisted sync state. */
export class ClientStore {
    private readonly lock = new Lock();
    private currentSettings: SyncSettings;
    private ignorePatterns: RegExp[];
    private syncState: SyncState;

    private constructor(
        stored: StoredClient,
        private readonly persistence: MetadataPersistenceProvider,
        private readonly logger?: Logger
    ) {
        this.currentSettings = resolveSettings(stored.settings);
        this.ignorePatterns = compileIgnorePatterns(
            this.currentSettings.ignorePatterns,
            logger
        );
        logger?.debug(
            `Loaded settings: ${JSON.stringify(redactSettings(this.currentSettings), null, 2)}`
        );

        const vaultKey = getVaultKey(this.currentSettings);
        const initial =
            stored.sync === undefined
                ? createEmptySyncState(vaultKey)
                : structuredClone(stored.sync);

        if (initial.vaultKey !== vaultKey && !isSyncStateEmpty(initial)) {
            throw new Error(
                "Incompatible vault identity. Preserve it for recovery and initialize a separate state store."
            );
        }

        this.syncState = { ...initial, vaultKey };
    }

    public get state(): Readonly<SyncState> {
        return this.syncState;
    }

    public get settings(): SyncSettings {
        return {
            ...this.currentSettings,
            ignorePatterns: [...this.currentSettings.ignorePatterns]
        };
    }

    public get documentCount(): number {
        let count = 0;
        for (const doc of Object.values(this.syncState.docs)) {
            if (doc.path !== undefined) {
                count++;
            }
        }

        return count;
    }

    public static async load(
        persistence: MetadataPersistenceProvider,
        logger?: Logger
    ): Promise<ClientStore> {
        const stored = (await persistence.load()) ?? {};
        return new ClientStore(stored, persistence, logger);
    }

    public isIgnored(path: RelativePath): boolean {
        return (
            isInternalPath(path) ||
            this.ignorePatterns.some((pattern) => pattern.test(path))
        );
    }

    public isOversized(size: number): boolean {
        return size > this.currentSettings.maxFileSizeMB * 1024 * 1024;
    }

    public isProtected(path: RelativePath, size: number): boolean {
        return this.isIgnored(path) || this.isOversized(size);
    }

    public cloneSync(): SyncState {
        return structuredClone(this.syncState);
    }

    public findDocumentId(path: RelativePath): DocumentId | undefined {
        for (const [id, doc] of Object.entries(this.syncState.docs)) {
            if (doc.path === path) {
                return id;
            }
        }

        return undefined;
    }

    public async saveSettings(
        change: Partial<SyncSettings>
    ): Promise<{ current: SyncSettings; previous: SyncSettings }> {
        const update = structuredClone(change);
        return this.lock.withLock(async () => {
            const previous = this.settings;
            const nextSettings: SyncSettings = {
                ...this.currentSettings,
                ...update,
                ignorePatterns: [
                    ...(update.ignorePatterns ??
                        this.currentSettings.ignorePatterns)
                ]
            };
            const vaultKey = getVaultKey(nextSettings);

            let nextSync = this.syncState;
            if (vaultKey !== this.syncState.vaultKey) {
                if (!isSyncStateEmpty(this.syncState)) {
                    throw new Error(
                        "Incompatible vault identity. Preserve it for recovery and initialize a separate state store."
                    );
                }

                nextSync = { ...this.cloneSync(), vaultKey };
            }

            await this.persistence.save({
                settings: nextSettings,
                sync: nextSync
            });
            this.currentSettings = nextSettings;
            this.syncState = nextSync;
            this.ignorePatterns = compileIgnorePatterns(
                nextSettings.ignorePatterns,
                this.logger
            );
            this.logger?.debug(
                `Updated settings: ${JSON.stringify(redactSettings(nextSettings))}`
            );
            return { current: this.settings, previous };
        });
    }

    public async commitSync(next: SyncState): Promise<void> {
        const snapshot = structuredClone(next);
        await this.lock.withLock(async () => {
            if (
                snapshot.inFlight !== undefined &&
                Object.keys(snapshot.inFlight).length === 0
            ) {
                delete snapshot.inFlight;
            }

            pruneDeadDocuments(snapshot);
            await this.persistence.save({
                settings: this.currentSettings,
                sync: snapshot
            });
            this.syncState = snapshot;
        });
    }
}
