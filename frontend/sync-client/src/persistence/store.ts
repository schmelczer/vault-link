import { Minimatch } from "minimatch";
import { PermanentSyncError } from "../errors/errors";
import type { VaultDocument } from "../services/types/VaultDocument";
import type { Logger } from "../tracing/logger";
import {
    getPathKey,
    isInternalPath,
    isWriteTemporaryPath
} from "../utils/portable-path";
import { EventListeners } from "../utils/data-structures/event-listeners";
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
    requestTimeoutMs: number;
    networkRetryIntervalMs: number;
    syncIntervalMs?: number | undefined;
}

export const CLIENT_DATA_FILENAME = "data.json";

export const DEFAULT_SETTINGS: SyncSettings = {
    remoteUri: "",
    token: "",
    vaultName: "default",
    isSyncEnabled: false,
    maxFileSizeMB: Infinity,
    ignorePatterns: [],
    webSocketRetryIntervalMs: 3500,
    requestTimeoutMs: 30_000,
    networkRetryIntervalMs: 1000,
    syncIntervalMs: undefined
};

export type RemoteDocMeta = Pick<
    VaultDocument,
    "path" | "version" | "contentVersion" | "contentSize" | "userId"
>;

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

    // Last observed SHA-256 hash on disk; undefined means unmaterialized.
    observedHash?: string;

    // Adapter-provided stat fingerprint captured before reading `observedHash`,
    // allowing subsequent scans and cold restarts to skip re-reading unchanged files.
    fingerprint?: string;
    localId?: string;

    // Last incorporated or acknowledged server content version and SHA-256 hash.
    baseContent?: ContentBase;

    // A clean version on a discarded server branch, retained until the new base is incorporated.
    discardedBranchHash?: string;
}

export type PendingOperation = InFlightDoc | LocalOperation;

export type LocalOperation =
    | {
          kind: "write";
          path: RelativePath;
          resultHash: string;
          base: ContentBase;
          baseVersion: VaultUpdateId;
          basePath?: RelativePath;
      }
    | { kind: "delete" }
    | {
          kind: "move";
          requestId: string;
          from: RelativePath;
          path: RelativePath;
          expectedHash: string;
          recoverable: boolean;
      };

export interface InFlightDoc {
    kind: "upload";
    requestId: string;
    baseStateTag: string;
    parentVersion: VaultUpdateId | null;
    path: RelativePath | null;
    hash?: string;
}

export interface SyncState {
    readonly vaultKey: string;
    headEventId?: VaultUpdateId;
    stateTag?: string;

    // A checkpoint covering operations newer than the last complete snapshot.
    pendingStateTag?: string;
    remoteDocs: Record<DocumentId, RemoteDocMeta>;
    docs: Record<DocumentId, DocState>;
    inFlight?: Record<DocumentId, PendingOperation>;
}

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

export function resolveSettings(
    partial: Partial<SyncSettings> | undefined
): SyncSettings {
    return {
        ...DEFAULT_SETTINGS,
        ...structuredClone(partial ?? {}),
        // JSON stores Infinity as null. Preserve explicit limits, including zero.
        maxFileSizeMB: partial?.maxFileSizeMB ?? DEFAULT_SETTINGS.maxFileSizeMB
    };
}

export function getVaultKey(
    settings: Partial<SyncSettings> | undefined
): string {
    const resolved = { ...DEFAULT_SETTINGS, ...settings };

    return JSON.stringify([
        resolved.remoteUri.replace(/\/$/u, ""),
        resolved.vaultName.trim().toLowerCase()
    ]);
}

export function redactSettings(value: Partial<SyncSettings>): object {
    return {
        ...value,
        ...(value.token === undefined ? {} : { token: "[REDACTED]" })
    };
}

// Obsidian configuration directories can be renamed. Protect both clients' state
// and its temporary/backup siblings independently of user-supplied ignore globs.
const clientMetadata =
    /^(?:\.vaultlink(?:\/|$)|(?:.*\/)?plugins\/vault-link\/data\.json(?:[./]|$))/iu;

export function createIgnoreMatcher(
    globs: readonly string[],
    logger?: Logger
): (path: RelativePath) => boolean {
    const patterns = globs
        .map((glob) => new Minimatch(glob, { dot: true }))
        .filter((pattern) => {
            if (pattern.makeRe() !== false) {
                return true;
            }

            logger?.warn(
                `Failed to parse '${pattern.pattern}' as a glob pattern, skipping it`
            );

            return false;
        });

    return (path) => {
        if (
            isInternalPath(path) ||
            isWriteTemporaryPath(path) ||
            clientMetadata.test(path)
        ) {
            return true;
        }

        // An excluded directory excludes its descendants on scans and downloads.
        let prefix = path;

        while (prefix) {
            const entry = prefix;

            if (
                patterns.some(
                    (pattern) =>
                        pattern.match(entry) || pattern.match(entry + "/")
                )
            ) {
                return true;
            }

            const slash = prefix.lastIndexOf("/");
            if (slash < 0) {
                break;
            }

            prefix = prefix.slice(0, slash);
        }

        return false;
    };
}

export function requireStateTag(state: SyncState): string {
    if (state.stateTag === undefined) {
        throw new PermanentSyncError("Missing vault snapshot checkpoint");
    }

    return state.stateTag;
}

export function createEmptySyncState(vaultKey: string): SyncState {
    return {
        vaultKey,
        remoteDocs: {},
        docs: {}
    };
}

// Preserve unsent bytes independently of a deleted or conflicting remote ID.
export function forkLocalDocument(
    state: SyncState,
    id: DocumentId,
    path: RelativePath,
    observedHash: string
): void {
    state.docs[crypto.randomUUID()] = { path, observedHash };
    Reflect.deleteProperty(state.docs, id);
    delete state.inFlight?.[id];
}

export function hasPendingOperations(
    inFlight: Readonly<Record<DocumentId, PendingOperation>> | undefined
): boolean {
    return inFlight !== undefined && Object.keys(inFlight).length > 0;
}

export function isSyncStateEmpty(state: Readonly<SyncState>): boolean {
    return (
        state.headEventId === undefined &&
        !hasPendingOperations(state.inFlight) &&
        Object.keys(state.docs).length === 0
    );
}

export function pruneDeadDocuments(
    state: SyncState,
    ids: Iterable<DocumentId> = Object.keys(state.docs)
): void {
    for (const id of ids) {
        const doc = state.docs[id];

        if (
            doc &&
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
    public readonly onSyncStateChanged = new EventListeners<[]>();

    private readonly lock = new Lock();
    private currentSettings: SyncSettings;
    private readonly metadataKey: string | undefined;
    private matchesIgnore: (path: RelativePath) => boolean;
    private syncState: SyncState;
    private owners: Map<RelativePath, DocumentId>;

    private constructor(
        stored: StoredClient,
        private readonly persistence: MetadataPersistenceProvider,
        private readonly logger?: Logger
    ) {
        const { vaultRelativePath } = persistence;
        this.metadataKey =
            vaultRelativePath === undefined
                ? undefined
                : getPathKey(vaultRelativePath);

        this.currentSettings = resolveSettings(stored.settings);
        this.matchesIgnore = createIgnoreMatcher(
            this.currentSettings.ignorePatterns,
            logger
        );

        logger?.debug(
            `Loaded settings: ${JSON.stringify(redactSettings(this.currentSettings), null, 2)}`
        );

        this.syncState = bindVault(
            this.currentSettings,
            structuredClone(stored.sync)
        );
        this.owners = this.indexChanges(this.syncState);
    }

    public get state(): Readonly<SyncState> {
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
        return {
            ...this.currentSettings,
            ignorePatterns: [...this.currentSettings.ignorePatterns]
        };
    }

    public isIgnored(path: RelativePath): boolean {
        const file = this.metadataKey;

        if (file !== undefined) {
            const candidate = getPathKey(path);

            if (
                candidate === file ||
                candidate.startsWith(file + ".") ||
                candidate.startsWith(file + "/")
            ) {
                return true;
            }
        }

        return this.matchesIgnore(path);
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
        return this.owners.get(path);
    }

    public async saveSettings(
        change: Partial<SyncSettings>
    ): Promise<{ current: SyncSettings; previous: SyncSettings }> {
        const update = structuredClone(change);

        return this.lock.withLock(async () => {
            const previous = this.settingsSnapshot();
            const nextSettings: SyncSettings = {
                ...this.currentSettings,
                ...update,
                ignorePatterns: [
                    ...(update.ignorePatterns ??
                        this.currentSettings.ignorePatterns)
                ]
            };
            const nextSync = bindVault(nextSettings, this.syncState);

            await this.persistence.save({
                settings: nextSettings,
                sync: nextSync
            });

            this.currentSettings = nextSettings;
            this.syncState = nextSync;

            if (update.ignorePatterns !== undefined) {
                this.matchesIgnore = createIgnoreMatcher(
                    nextSettings.ignorePatterns,
                    this.logger
                );
            }

            this.logger?.debug(
                `Updated settings: ${JSON.stringify(redactSettings(nextSettings))}`
            );

            return { current: this.settingsSnapshot(), previous };
        });
    }

    public async commitSync(
        next: SyncState,
        changedIds?: ReadonlySet<DocumentId>
    ): Promise<void> {
        const snapshot = changedIds
            ? this.snapshotChanges(next, changedIds)
            : structuredClone(next);

        await this.lock.withLock(async () => {
            if (!hasPendingOperations(snapshot.inFlight)) {
                delete snapshot.inFlight;
            }

            pruneDeadDocuments(snapshot, changedIds);
            const owners = this.indexChanges(snapshot, changedIds);

            await this.persistence.save(
                {
                    settings: this.currentSettings,
                    sync: snapshot
                },
                changedIds
            );

            this.syncState = snapshot;
            this.owners = owners;
        });

        this.onSyncStateChanged.trigger();
    }

    private indexChanges(
        snapshot: SyncState,
        ids?: ReadonlySet<DocumentId>
    ): Map<RelativePath, DocumentId> {
        if (
            ids &&
            [...ids].every(
                (id) =>
                    this.syncState.docs[id]?.path === snapshot.docs[id]?.path
            )
        ) {
            return this.owners;
        }

        const owners = new Map<RelativePath, DocumentId>();

        for (const [id, doc] of Object.entries(snapshot.docs)) {
            if (doc.path !== undefined) {
                if (owners.has(doc.path)) {
                    throw new Error("Multiple documents claim " + doc.path);
                }

                owners.set(doc.path, id);
            }
        }

        return owners;
    }

    private snapshotChanges(
        next: SyncState,
        ids: ReadonlySet<DocumentId>
    ): SyncState {
        // Reuse the immutable, previously committed entries. The operation draft remains
        // independently mutable while a persistence provider retains its snapshot.
        const { docs, remoteDocs, inFlight, ...header } = next;

        function updated<T>(
            previous: Record<string, T>,
            draft: Record<string, T>
        ): Record<string, T> {
            const rows = { ...previous };

            for (const id of ids) {
                const row = draft[id];
                if (row === undefined) {
                    Reflect.deleteProperty(rows, id);
                } else {
                    rows[id] = structuredClone(row);
                }
            }

            return rows;
        }

        return {
            ...structuredClone(header),
            docs: updated(this.syncState.docs, docs),
            remoteDocs: updated(this.syncState.remoteDocs, remoteDocs),
            ...(inFlight && {
                inFlight: updated(this.syncState.inFlight ?? {}, inFlight)
            })
        };
    }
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
