import type { FileManifest } from "../services/types/FileManifest";
import type { PushContentType } from "../services/protocol-types";
import type { LocalEvent } from "../sync-operations/local-scan";
import type { SyncSettings } from "./settings";
import { Lock } from "../utils/data-structures/locks";

export type VaultUpdateId = number;
export type DocumentId = string;
export type RelativePath = string;

export interface ContentHead {
    vaultUpdateId: VaultUpdateId;
    contentSize: number;
}

export interface ContentBase {
    version: VaultUpdateId;
    hash: string;
}

export interface DocState {
    // Incorporated server path base (frozen while excluded so un-ignoring preserves 3-way merge).
    basePath?: RelativePath;

    // Local namespace path (present for materialized files and unmaterialized remote docs; absent if locally deleted).
    path?: RelativePath;

    // Last observed SHA-256 hash on disk; undefined means unmaterialized; "" means awaiting hash.
    observedHash?: string;

    // Adapter-provided stat fingerprint captured before reading `observedHash`,
    // allowing subsequent scans and cold restarts to skip re-reading unchanged files.
    fingerprint?: string;

    // Last incorporated or acknowledged server content version and SHA-256 hash.
    baseContent?: ContentBase;

    // Newer remote version awaiting incorporation (including deferred oversized/excluded downloads).
    remoteHead?: ContentHead;

    // Saved only before a true conflicting 3-way text merge so an interrupted commit need not merge twice.
    pendingMerge?: {
        base: ContentBase;
        resultHash: string;
    };

    // Detached hash from abandoned server history after a backup restore.
    recoveryHash?: string;
}

export interface InFlightContentAttempt {
    requestId: string;
    hash: string;
    payloadType?: PushContentType;
}

export interface InFlightContent {
    parentVersion: VaultUpdateId | null;
    attempts: InFlightContentAttempt[];
}

export interface InFlightManifestAttempt {
    requestId: string;
    deltaHash?: string;
}

export interface InFlightManifest {
    parentManifestId: VaultUpdateId;
    attempts: InFlightManifestAttempt[];
}

export interface InFlightUploads {
    content?: Record<DocumentId, InFlightContent>;
    manifest?: InFlightManifest;
}

export interface SyncState {
    readonly vaultKey: string;

    // Incorporated server event cursor; absent until bootstrap snapshot or after history recovery.
    cursor?: VaultUpdateId;

    // Server history incarnation token committed atomically with sync state.
    historyCheckpoint?: string;

    // Latest incorporated server manifest (CAS parent and excluded fallback).
    remoteManifest: FileManifest;

    // Observed local explicit/tracked directories, including ancestors.
    directories: RelativePath[];

    // Unified per-document state; dead entries are pruned once deleted from both sides.
    docs: Record<DocumentId, DocState>;

    // Tiny upload receipts (~100B) resolved via event.requestId during /events-since catchup.
    inFlight?: InFlightUploads;

    // Raw unbound host identity events, consumed atomically inside commitSync().
    pendingEvents?: LocalEvent[];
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

export function createEmptySyncState(vaultKey: string): SyncState {
    return {
        vaultKey,
        remoteManifest: { fileManifestId: 0, entries: {} },
        directories: [],
        docs: {}
    };
}

export function hasInFlightUploads(
    inFlight: InFlightUploads | undefined
): boolean {
    if (!inFlight) {
        return false;
    }

    return (
        inFlight.manifest !== undefined ||
        (inFlight.content !== undefined &&
            Object.keys(inFlight.content).length > 0)
    );
}

export function isSyncStateEmpty(state: Readonly<SyncState>): boolean {
    return (
        state.cursor === undefined &&
        !hasInFlightUploads(state.inFlight) &&
        (state.pendingEvents?.length ?? 0) === 0 &&
        Object.keys(state.docs).length === 0 &&
        state.directories.length === 0
    );
}

export function pruneDeadDocuments(state: SyncState): void {
    const remoteEntries = state.remoteManifest.entries;
    const inFlightContent = state.inFlight?.content;
    for (const [id, doc] of Object.entries(state.docs)) {
        if (
            doc.path === undefined &&
            doc.basePath === undefined &&
            doc.remoteHead === undefined &&
            remoteEntries[id] === undefined &&
            inFlightContent?.[id] === undefined
        ) {
            Reflect.deleteProperty(state.docs, id);
        }
    }
}

export function cleanupInFlight(state: SyncState): void {
    const { inFlight } = state;
    if (!inFlight) {
        return;
    }

    if (
        inFlight.content !== undefined &&
        Object.keys(inFlight.content).length === 0
    ) {
        delete inFlight.content;
    }

    if (inFlight.content === undefined && inFlight.manifest === undefined) {
        delete state.inFlight;
    }
}

/** Single atomic owner of settings, sync state, pending local events, and save uncertainty. */
export class ClientStore {
    private readonly lock = new Lock();
    private stored: StoredClient;
    private syncState: SyncState;
    private uncertain = false;
    private failedPendingEvents: LocalEvent[] = [];

    private constructor(
        stored: StoredClient,
        vaultKey: string,
        private readonly persistence: MetadataPersistenceProvider
    ) {
        this.stored = stored;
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

    public get initialSettings(): Partial<SyncSettings> | undefined {
        return this.stored.settings;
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

    public get hasPendingEvents(): boolean {
        return (
            (this.syncState.pendingEvents?.length ?? 0) > 0 ||
            this.failedPendingEvents.length > 0
        );
    }

    public static async load(
        persistence: MetadataPersistenceProvider,
        getVaultKey: (settings: Partial<SyncSettings> | undefined) => string
    ): Promise<ClientStore> {
        const stored = (await persistence.load()) ?? {};
        return new ClientStore(
            stored,
            getVaultKey(stored.settings),
            persistence
        );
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

    public async reloadIfUncertain(): Promise<void> {
        await this.lock.withLock(async () => {
            if (!this.uncertain && this.failedPendingEvents.length === 0) {
                return;
            }

            await this.reloadLocked();
        });
    }

    public async bindVault(vaultKey: string): Promise<void> {
        await this.lock.withLock(async () => {
            if (this.uncertain) {
                await this.reloadLocked();
            }

            if (this.syncState.vaultKey === vaultKey) {
                return;
            }

            if (!isSyncStateEmpty(this.syncState)) {
                throw new Error(
                    "Incompatible vault identity. Preserve it for recovery and initialize a separate state store."
                );
            }

            const next: SyncState = { ...this.cloneSync(), vaultKey };
            await this.persistLocked({ ...this.stored, sync: next }, next);
        });
    }

    public async saveSettings(
        settings: SyncSettings,
        vaultKey?: string
    ): Promise<void> {
        const clonedSettings = structuredClone(settings);
        await this.lock.withLock(async () => {
            if (this.uncertain) {
                await this.reloadLocked();
            }

            let nextSync = this.syncState;
            let nextStored: StoredClient = {
                ...this.stored,
                settings: clonedSettings
            };
            if (vaultKey !== undefined && vaultKey !== this.syncState.vaultKey) {
                if (!isSyncStateEmpty(this.syncState) || this.hasPendingEvents) {
                    throw new Error(
                        "Incompatible vault identity. Preserve it for recovery and initialize a separate state store."
                    );
                }

                nextSync = { ...this.cloneSync(), vaultKey };
                nextStored = { ...nextStored, sync: nextSync };
            }

            await this.persistLocked(nextStored, nextSync);
        });
    }

    public async appendPendingEvent(event: LocalEvent): Promise<void> {
        const cloned = structuredClone(event);
        await this.lock.withLock(async () => {
            if (this.uncertain) {
                await this.reloadLocked();
            }

            const next = this.cloneSync();
            const existing = next.pendingEvents ?? [];
            if (!existing.some((entry) => entry.changeId === cloned.changeId)) {
                next.pendingEvents = [...existing, cloned];
            }

            try {
                await this.persistLocked({ ...this.stored, sync: next }, next);
            } catch (error) {
                if (
                    !this.failedPendingEvents.some(
                        (entry) => entry.changeId === cloned.changeId
                    )
                ) {
                    this.failedPendingEvents.push(cloned);
                }

                throw error;
            }
        });
    }

    /**
     * Atomically persist a new SyncState while preserving any pendingEvents
     * appended concurrently that are not in `consumedEventIds`.
     */
    public async commitSync(
        next: SyncState,
        consumedEventIds?: ReadonlySet<string>
    ): Promise<void> {
        const snapshot = structuredClone(next);
        await this.lock.withLock(async () => {
            if (this.uncertain) {
                throw new Error(
                    "Reload saved state before retrying an uncertain save"
                );
            }

            const currentEvents = this.syncState.pendingEvents ?? [];
            const remaining = consumedEventIds
                ? currentEvents.filter(
                      (event) => !consumedEventIds.has(event.changeId)
                  )
                : [...currentEvents];
            if (remaining.length > 0) {
                snapshot.pendingEvents = remaining;
            } else {
                delete snapshot.pendingEvents;
            }

            cleanupInFlight(snapshot);
            pruneDeadDocuments(snapshot);
            await this.persistLocked(
                { ...this.stored, sync: snapshot },
                snapshot
            );
        });
    }

    public async flush(): Promise<void> {
        await this.lock.withLock(async () => {
            if (this.uncertain || this.failedPendingEvents.length > 0) {
                await this.reloadLocked();
            }
        });
    }

    private async persistLocked(
        nextStored: StoredClient,
        nextSync: SyncState
    ): Promise<void> {
        const payload = structuredClone(nextStored);
        this.uncertain = true;
        await this.persistence.save(payload);
        this.stored = payload;
        this.syncState = structuredClone(nextSync);
        this.uncertain = false;
    }

    private async reloadLocked(): Promise<void> {
        const loaded = (await this.persistence.load()) ?? {};
        this.stored = structuredClone(loaded);
        this.syncState =
            loaded.sync === undefined
                ? createEmptySyncState(this.syncState.vaultKey)
                : structuredClone(loaded.sync);
        this.uncertain = false;

        if (this.failedPendingEvents.length > 0) {
            const existing = this.syncState.pendingEvents ?? [];
            const existingIds = new Set(
                existing.map((event) => event.changeId)
            );
            const missing = this.failedPendingEvents.filter(
                (event) => !existingIds.has(event.changeId)
            );
            if (missing.length > 0) {
                const next = this.cloneSync();
                next.pendingEvents = [...existing, ...missing];
                await this.persistLocked({ ...this.stored, sync: next }, next);
            }

            this.failedPendingEvents = [];
        }
    }
}
