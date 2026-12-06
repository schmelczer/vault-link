import { v4 as uuid } from "uuid";
import {
    FileKind,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import {
    applyFilePlan,
    type PlannedContentWrite
} from "../file-operations/file-apply";
import {
    createEmptySyncState,
    hasInFlightUploads,
    type ClientStore,
    type ContentHead,
    type DocumentId,
    type RelativePath,
    type SyncState,
    type VaultUpdateId
} from "../persistence/store";
import type { Settings } from "../persistence/settings";
import type { SyncService } from "../services/sync-service";
import type { ServerConfig } from "../services/server-config";
import type { WebSocketManager } from "../services/websocket-manager";
import type { EventBatch } from "../services/types/EventBatch";
import type { FileManifest } from "../services/types/FileManifest";
import type { VaultSnapshot } from "../services/types/VaultSnapshot";
import { SyncEventType, UpdateResponseType } from "../services/protocol-types";
import {
    AuthenticationError,
    LocalChangesDuringReconciliation,
    PermanentSyncError,
    ServerHistoryChangedError,
    ServerVersionMismatchError,
    SyncResetError
} from "../errors/errors";
import {
    SyncStatus,
    SyncType,
    type SyncHistory
} from "../tracing/sync-history";
import type { Logger } from "../tracing/logger";
import type { FixedSizeDocumentCache } from "../utils/data-structures/fix-sized-cache";
import { EventListeners } from "../utils/data-structures/event-listeners";
import { toHashedSnapshot, type HashedSnapshot } from "../snapshot";
import { isInternalPath } from "../utils/portable-path";
import { ContentSync, selectContentHead } from "./content";
import {
    LocalEventType,
    LocalScanner,
    type LocalEvent,
    type ScanResult
} from "./local-scan";
import {
    applyManifestUpdate,
    buildUploadManifest,
    hasPendingManifestReconciliation,
    isDocExcluded,
    localFileManifestEntries,
    manifestDirectories,
    reconcileManifest,
    validateFileManifest
} from "./manifest";

export interface SyncLoopOptions {
    logger: Logger;
    store: ClientStore;
    settings: Settings;
    service: SyncService;
    websocket: WebSocketManager;
    fs: FileSystemOperations;
    serverConfig: ServerConfig;
    history: SyncHistory;
    contentCache: FixedSizeDocumentCache;
    onPathsChanged?: (paths: readonly RelativePath[]) => void;
}

export interface FoldedRemoteResult {
    state: SyncState;
    remoteManifest: FileManifest;
    heads: Record<DocumentId, ContentHead>;
    cursor: VaultUpdateId;
    hasRemoteChanges: boolean;
    hasManifestChanges: boolean;
}

export interface DocumentStatusContext {
    hasScanned: boolean;
    dirtyPaths: ReadonlySet<RelativePath>;
    ignoredFiles: ReadonlySet<RelativePath>;
    isIgnored: (path: RelativePath) => boolean;
}

/**
 * Pure fold of one `/events-since` page: enforces strict contiguity, applies
 * manifest deltas, and resolves `state.inFlight` upload receipts inline via
 * `event.requestId` so lost ACKs never cause self-merges or lost undos.
 */
export function foldRemoteEventBatch(
    previous: FoldedRemoteResult,
    batch: EventBatch,
    isIgnored: (path: RelativePath) => boolean,
    ignoredFiles: ReadonlySet<RelativePath>
): FoldedRemoteResult {
    const next: FoldedRemoteResult = {
        state: structuredClone(previous.state),
        remoteManifest: structuredClone(previous.remoteManifest),
        heads: structuredClone(previous.heads),
        cursor: previous.cursor,
        hasRemoteChanges: previous.hasRemoteChanges,
        hasManifestChanges: previous.hasManifestChanges
    };

    for (const event of batch.events) {
        if (event.eventId <= next.cursor) {
            continue;
        }

        if (event.eventId !== next.cursor + 1) {
            throw new PermanentSyncError(
                "Non-contiguous event history; refusing to skip changes"
            );
        }

        next.cursor = event.eventId;
        if (event.type === SyncEventType.FileManifest) {
            const delta = event.fileManifest;
            if (delta.fileManifestId !== event.eventId) {
                throw new PermanentSyncError(
                    "Manifest version does not match its event ID"
                );
            }

            const inFlightManifest = next.state.inFlight?.manifest;
            const matchedOwn =
                inFlightManifest?.attempts.some(
                    (attempt) => attempt.requestId === event.requestId
                ) === true;

            if (delta.fileManifestId < next.remoteManifest.fileManifestId) {
                continue;
            }

            if (delta.fileManifestId > next.remoteManifest.fileManifestId) {
                if (
                    delta.parentFileManifestId !==
                    next.remoteManifest.fileManifestId
                ) {
                    throw new PermanentSyncError(
                        "Manifest changes do not match the incorporated parent"
                    );
                }

                next.remoteManifest = applyManifestUpdate(
                    next.remoteManifest,
                    delta,
                    delta.fileManifestId
                );

                if (matchedOwn) {
                    // Our own manifest push won: advance the incorporated base
                    // without overwriting newer local renames/deletes.
                    next.state.remoteManifest = structuredClone(
                        next.remoteManifest
                    );
                    for (const [id, path] of Object.entries(delta.changes)) {
                        const doc = next.state.docs[id];
                        if (
                            isDocExcluded(
                                doc,
                                path ?? undefined,
                                isIgnored,
                                ignoredFiles
                            )
                        ) {
                            continue;
                        }

                        if (path === null) {
                            if (doc) {
                                delete doc.basePath;
                            }
                        } else {
                            (next.state.docs[id] ??= {}).basePath = path;
                        }
                    }

                    delete next.state.inFlight?.manifest;
                } else {
                    if (
                        inFlightManifest !== undefined &&
                        delta.fileManifestId > inFlightManifest.parentManifestId
                    ) {
                        delete next.state.inFlight?.manifest;
                    }

                    next.hasRemoteChanges = true;
                    next.hasManifestChanges = true;
                }
            } else if (matchedOwn) {
                delete next.state.inFlight?.manifest;
            }

            next.remoteManifest.userId = delta.userId;
            next.remoteManifest.deviceId = delta.deviceId;
        } else {
            const { documentId, vaultUpdateId, contentSize } = event.document;
            const receipt = next.state.inFlight?.content?.[documentId];
            const matchedAttempt = receipt?.attempts.find(
                (attempt) => attempt.requestId === event.requestId
            );

            if (matchedAttempt !== undefined) {
                const doc = (next.state.docs[documentId] ??= {});
                doc.baseContent = {
                    version: vaultUpdateId,
                    hash: matchedAttempt.hash
                };
                delete doc.remoteHead;
                delete doc.recoveryHash;
                Reflect.deleteProperty(next.heads, documentId);
                if (next.state.inFlight?.content) {
                    Reflect.deleteProperty(
                        next.state.inFlight.content,
                        documentId
                    );
                }

                continue;
            }

            if (
                receipt !== undefined &&
                vaultUpdateId > (receipt.parentVersion ?? 0) &&
                next.state.inFlight?.content
            ) {
                Reflect.deleteProperty(next.state.inFlight.content, documentId);
            }

            const existingBase =
                next.state.docs[documentId]?.baseContent?.version ?? 0;
            if (vaultUpdateId <= existingBase) {
                continue;
            }

            const current = next.heads[documentId];
            if (
                current === undefined ||
                current.vaultUpdateId < vaultUpdateId
            ) {
                next.heads[documentId] = { vaultUpdateId, contentSize };
                next.hasRemoteChanges = true;
            }
        }
    }

    if (
        batch.endEventId !== next.cursor ||
        batch.endEventId > batch.headEventId ||
        (next.cursor === previous.cursor && next.cursor < batch.headEventId)
    ) {
        throw new PermanentSyncError("Incomplete event batch");
    }

    return next;
}

export function isDocumentUpToDate(
    state: Readonly<SyncState>,
    path: RelativePath,
    context: DocumentStatusContext
): boolean {
    if (
        state.cursor === undefined ||
        !context.hasScanned ||
        context.dirtyPaths.has(path) ||
        context.ignoredFiles.has(path) ||
        context.isIgnored(path)
    ) {
        return false;
    }

    const entry = Object.entries(state.docs).find(
        ([, doc]) => doc.path === path
    );
    if (entry === undefined) {
        return false;
    }

    const [id, doc] = entry;
    if (
        doc.observedHash === undefined ||
        doc.baseContent === undefined ||
        doc.observedHash !== doc.baseContent.hash ||
        state.remoteManifest.entries[id] !== path
    ) {
        return false;
    }

    if (
        doc.remoteHead !== undefined &&
        doc.remoteHead.vaultUpdateId > doc.baseContent.version
    ) {
        return false;
    }

    if (state.inFlight?.content?.[id] !== undefined) {
        return false;
    }

    if (state.inFlight?.manifest !== undefined) {
        return false;
    }

    return true;
}

export type HistoryRecoveryObservation =
    | { type: "missing" }
    | { type: "protected" }
    | { type: "present"; hash: string };

/** Abandon old server versions while retaining files and distinguishing unsent edits. */
export function recoverHistoryState(
    previous: Readonly<SyncState>,
    observations: Readonly<Record<DocumentId, HistoryRecoveryObservation>>,
    createId: () => DocumentId = uuid
): SyncState {
    const next = createEmptySyncState(previous.vaultKey);
    const oldDirectories = manifestDirectories(previous.remoteManifest);
    if (oldDirectories.size > 0) {
        next.remoteManifest.directories = [...oldDirectories];
    }

    for (const [id, doc] of Object.entries(previous.docs)) {
        if (doc.path === undefined) {
            continue;
        }

        const observation = observations[id];
        if (observation === undefined) {
            throw new Error(`Missing history recovery observation for ${id}`);
        }

        if (observation.type === "missing") {
            continue;
        }

        const publishedPath = previous.remoteManifest.entries[id];
        const wasPublished = publishedPath !== undefined;
        if (observation.type === "protected") {
            const localId =
                doc.baseContent !== undefined && !wasPublished
                    ? createId()
                    : id;
            next.docs[localId] = {
                path: doc.path,
                observedHash: doc.observedHash ?? "",
                ...(publishedPath !== undefined
                    ? { basePath: publishedPath }
                    : {}),
                ...(doc.baseContent !== undefined && wasPublished
                    ? { recoveryHash: doc.baseContent.hash }
                    : {})
            };
            continue;
        }

        // Content accepted without membership is still local work after a restore.
        const clean =
            wasPublished && doc.baseContent?.hash === observation.hash;
        const localId =
            doc.baseContent !== undefined && !clean ? createId() : id;
        next.docs[localId] = {
            path: doc.path,
            observedHash: observation.hash,
            ...(clean ? { recoveryHash: observation.hash } : {})
        };
    }

    return next;
}

/**
 * Unified serialized sync loop + coordinator: owns scheduling, retries,
 * delta event catchup, fast targeted edits, batched uploads, and recovery.
 */
export class SyncLoop {
    public readonly onReadyForEvents = new EventListeners<() => void>();
    public readonly onServerHistoryChanged = new EventListeners<() => void>();
    public readonly onRemainingOperationsCountChanged = new EventListeners<
        (count: number) => unknown
    >();

    public readonly content: ContentSync;
    private readonly scanner: LocalScanner;
    private readonly dirtyPaths = new Set<RelativePath>();
    private ignoredFiles = new Set<RelativePath>();
    private localEventRevision = 0;
    private hasFullScan = false;
    private needsFullScan = true;
    private wsHeadEventId?: VaultUpdateId;

    private stopped = true;
    private dirty = false;
    private activeAttempt?: Promise<void>;
    private timer?: ReturnType<typeof setTimeout>;
    private failure?: Error;

    public constructor(private readonly options: SyncLoopOptions) {
        this.content = new ContentSync(
            options.settings,
            options.service,
            options.fs,
            options.serverConfig,
            options.contentCache
        );
        this.scanner = new LocalScanner(options.fs, options.settings);

        options.websocket.onWebSocketStatusChanged.add((connected) => {
            if (!connected) {
                this.wsHeadEventId = undefined;
            }

            this.requestSync({ fullScan: true });
        });
        options.websocket.onRemoteVaultUpdateReceived.add(
            async (headEventId) => {
                this.wsHeadEventId = Math.max(
                    this.wsHeadEventId ?? 0,
                    headEventId
                );
                const { cursor } = this.options.store.state;
                if (
                    cursor !== undefined &&
                    headEventId <= cursor &&
                    this.hasFullScan &&
                    !this.needsFullScan &&
                    this.dirtyPaths.size === 0 &&
                    !this.options.store.hasPendingEvents &&
                    !hasInFlightUploads(this.options.store.state.inFlight)
                ) {
                    return;
                }

                this.requestSync();
            }
        );
    }

    public get isInitialized(): boolean {
        return this.options.store.state.cursor !== undefined;
    }

    public get isBusy(): boolean {
        return (
            this.activeAttempt !== undefined ||
            this.dirty ||
            this.failure !== undefined ||
            hasInFlightUploads(this.options.store.state.inFlight)
        );
    }

    public isDocumentUpToDate(path: RelativePath): boolean {
        return isDocumentUpToDate(this.options.store.state, path, {
            hasScanned: this.hasFullScan,
            dirtyPaths: this.dirtyPaths,
            ignoredFiles: this.ignoredFiles,
            isIgnored: (candidate) => this.options.settings.isIgnored(candidate)
        });
    }

    public start(): void {
        this.stopped = false;
        this.failure = undefined;
        this.hasFullScan = false;
        this.needsFullScan = true;
        this.wsHeadEventId = undefined;
        this.scanner.invalidateAll();
        this.requestSync({ fullScan: true });
    }

    public async stop(): Promise<void> {
        this.stopped = true;
        this.wsHeadEventId = undefined;
        clearTimeout(this.timer);
        this.timer = undefined;
        await this.activeAttempt;
    }

    public requestSync(options?: { fullScan?: boolean }): void {
        if (options?.fullScan === true) {
            this.needsFullScan = true;
        }

        if (this.stopped) {
            return;
        }

        this.dirty = true;
        if (this.activeAttempt !== undefined) {
            return;
        }

        clearTimeout(this.timer);
        this.timer = undefined;
        this.failure = undefined;

        const attempt = Promise.withResolvers<undefined>();
        this.activeAttempt = attempt.promise
            .catch((error: unknown) => {
                this.failure =
                    error instanceof Error
                        ? error
                        : new Error(String(error), { cause: error });
            })
            .finally(() => {
                this.finishAttempt();
            });

        try {
            this.onRemainingOperationsCountChanged.trigger(1);
            if (this.isStopped()) {
                attempt.resolve(undefined);
            } else {
                void this.runAttempt().then(() => {
                    attempt.resolve(undefined);
                }, attempt.reject);
            }
        } catch (error) {
            attempt.reject(error);
        }
    }

    public async waitUntilFinished(): Promise<void> {
        while (this.activeAttempt !== undefined) {
            await this.activeAttempt;
        }

        if (this.failure !== undefined) {
            throw this.failure;
        }
    }

    public async recordLocalEvent(event: LocalEvent): Promise<void> {
        this.localEventRevision++;
        this.needsFullScan = true;
        if (event.type === LocalEventType.Move) {
            this.dirtyPaths.add(event.oldPath);
            this.dirtyPaths.add(event.relativePath);
            this.scanner.invalidatePath(event.oldPath);
            this.scanner.invalidatePath(event.relativePath);
        } else {
            this.dirtyPaths.add(event.path);
            this.scanner.invalidatePath(event.path);
        }

        try {
            await this.options.store.appendPendingEvent(event);
        } finally {
            this.requestSync({ fullScan: true });
        }
    }

    public notifyContentUpdated(path: RelativePath): void {
        this.dirtyPaths.add(path);
        this.scanner.invalidatePath(path);
        this.requestSync();
    }

    public async syncLocallyCreatedFile(path: RelativePath): Promise<void> {
        await this.recordLocalEvent({
            type: LocalEventType.Create,
            path,
            documentId: uuid(),
            changeId: uuid()
        });
    }

    public async syncLocallyDeletedFile(path: RelativePath): Promise<void> {
        await this.recordLocalEvent({
            type: LocalEventType.Delete,
            path,
            changeId: uuid()
        });
    }

    public async syncLocallyUpdatedFile({
        oldPath,
        relativePath
    }: {
        oldPath?: RelativePath;
        relativePath: RelativePath;
    }): Promise<void> {
        if (
            oldPath !== undefined &&
            oldPath !== "" &&
            !isInternalPath(oldPath) &&
            !isInternalPath(relativePath)
        ) {
            await this.recordLocalEvent({
                type: LocalEventType.Move,
                oldPath,
                relativePath,
                changeId: uuid()
            });
        } else {
            this.notifyContentUpdated(relativePath);
        }
    }

    public async flushLocalEvents(): Promise<void> {
        await this.options.store.flush();
    }

    public async reloadLocalState(): Promise<void> {
        await this.options.store.reloadIfUncertain();
    }

    private isStopped(): boolean {
        return this.stopped;
    }

    private hasActiveAttempt(): boolean {
        return this.activeAttempt !== undefined;
    }

    private assertRevision(expected: number): void {
        if (expected !== this.localEventRevision) {
            throw new LocalChangesDuringReconciliation();
        }
    }

    private finishAttempt(): void {
        this.activeAttempt = undefined;
        const remaining =
            this.failure !== undefined ||
            hasInFlightUploads(this.options.store.state.inFlight)
                ? 1
                : 0;
        this.onRemainingOperationsCountChanged.trigger(remaining);

        // Observer callback may already have started another attempt.
        if (this.hasActiveAttempt() || this.isStopped()) {
            return;
        }

        if (this.dirty && this.failure === undefined) {
            this.requestSync();
            return;
        }

        if (
            this.failure instanceof PermanentSyncError ||
            this.failure instanceof AuthenticationError ||
            this.failure instanceof ServerVersionMismatchError
        ) {
            return;
        }

        const { syncIntervalMs, networkRetryIntervalMs } =
            this.options.settings.getSettings();
        const intervalMs =
            this.failure === undefined
                ? syncIntervalMs
                : networkRetryIntervalMs;
        if (intervalMs !== undefined && intervalMs !== 0) {
            const periodicFullScan = this.failure === undefined;
            this.timer = setTimeout(() => {
                this.requestSync({ fullScan: periodicFullScan });
            }, intervalMs);
        }
    }

    private async runAttempt(): Promise<void> {
        try {
            await this.initialize();
            if (!this.stopped) {
                this.onReadyForEvents.trigger();
            }

            while (this.dirty && !this.stopped) {
                this.dirty = false;
                if (await this.synchronizePass()) {
                    this.dirty = true;
                }
            }
        } catch (error) {
            await this.handleFailure(error);
        }
    }

    private async handleFailure(error: unknown): Promise<void> {
        if (error instanceof ServerHistoryChangedError && !this.stopped) {
            try {
                this.options.logger.warn(
                    `${error.message} VaultLink is starting recovery automatically.`
                );
                this.onServerHistoryChanged.trigger();
                await this.recoverServerHistory();
                this.requestSync({ fullScan: true });
                return;
            } catch (recoveryError) {
                this.handleAttemptError(recoveryError);
                return;
            }
        }

        this.handleAttemptError(error);
    }

    private observeServerHead(eventId: VaultUpdateId): void {
        if (this.wsHeadEventId !== undefined && eventId > this.wsHeadEventId) {
            this.wsHeadEventId = eventId;
        }
    }

    private handleAttemptError(error: unknown): void {
        if (error instanceof LocalChangesDuringReconciliation) {
            this.requestSync({ fullScan: true });
            return;
        }

        if (error instanceof SyncResetError && this.stopped) {
            return;
        }

        this.wsHeadEventId = undefined;
        this.options.serverConfig.reset();
        this.options.logger.error(`Sync paused for retry: ${String(error)}`);
        throw error;
    }

    private async initialize(): Promise<void> {
        await this.options.store.reloadIfUncertain();
        if (!this.isInitialized) {
            this.options.service.resetHistory();
        }

        await this.options.serverConfig.getConfig();
        if (!this.isInitialized) {
            const snapshot = await this.options.service.getVaultSnapshot();
            await this.applySnapshot(snapshot);
        }
    }

    private async applySnapshot(snapshot: VaultSnapshot): Promise<void> {
        validateFileManifest(
            snapshot.fileManifest.entries,
            snapshot.fileManifest.directories
        );
        const revision = this.localEventRevision;
        const paths = new Set(this.dirtyPaths);
        this.dirtyPaths.clear();
        this.needsFullScan = false;
        const scan = await this.scanner
            .scanFull(this.options.store.state, snapshot.fileManifest.entries)
            .catch((error: unknown) => {
                for (const path of paths) {
                    this.dirtyPaths.add(path);
                }

                this.needsFullScan = true;
                throw error;
            });

        this.assertRevision(revision);
        this.ignoredFiles = scan.ignoredFiles;
        this.hasFullScan = true;

        const heads: Record<DocumentId, ContentHead> = {};
        for (const doc of snapshot.documents) {
            heads[doc.documentId] = selectContentHead(doc);
        }

        this.observeServerHead(snapshot.headEventId);
        await this.reconcileAndApply(
            scan,
            snapshot.fileManifest,
            snapshot.headEventId,
            heads,
            revision,
            true
        );
    }

    private async synchronizePass(): Promise<boolean> {
        const { state } = this.options.store;
        const { cursor } = state;
        if (cursor === undefined) {
            await this.initialize();
            return true;
        }

        const pendingRemoteWork = Object.values(state.docs).some((doc) => {
            const deferredOversized =
                doc.remoteHead !== undefined &&
                this.options.settings.isOversized(doc.remoteHead.contentSize);
            if (deferredOversized) {
                return false;
            }

            if (doc.remoteHead !== undefined) {
                return true;
            }

            return (
                doc.path !== undefined &&
                doc.observedHash === undefined &&
                !this.options.settings.isIgnored(doc.path)
            );
        });
        const wsUpToDate =
            this.options.websocket.isWebSocketConnected &&
            this.wsHeadEventId !== undefined &&
            this.wsHeadEventId <= cursor;
        const canSkipRemotePull =
            wsUpToDate &&
            !hasInFlightUploads(state.inFlight) &&
            !pendingRemoteWork &&
            !this.needsFullScan &&
            !this.options.store.hasPendingEvents;

        // Fast no-op exit when WebSocket confirms no newer events and no local work exists.
        if (
            canSkipRemotePull &&
            this.hasFullScan &&
            this.dirtyPaths.size === 0 &&
            !this.hasPendingLocalUploads(state)
        ) {
            return false;
        }

        // Fast-path for routine content edits on known files (skips full vault walk).
        if (canSkipRemotePull && this.hasFullScan && this.dirtyPaths.size > 0) {
            const revision = this.localEventRevision;
            const paths = new Set(this.dirtyPaths);
            this.dirtyPaths.clear();
            let targeted: ScanResult | undefined = undefined;
            try {
                targeted = await this.scanner.scanTargeted(
                    state,
                    paths,
                    this.ignoredFiles
                );
                if (targeted !== undefined) {
                    this.assertRevision(revision);
                    await this.options.store.commitSync(targeted.state);
                }
            } catch (error) {
                for (const path of paths) {
                    this.dirtyPaths.add(path);
                }

                throw error;
            }

            if (targeted !== undefined) {
                return this.uploadChanges(targeted.snapshots, revision);
            }

            for (const path of paths) {
                this.dirtyPaths.add(path);
            }

            this.needsFullScan = true;
        }

        // 1. Pull and fold incremental remote delta events (resolving inFlight receipts inline).
        const remote =
            canSkipRemotePull && !this.needsFullScan
                ? {
                  state: this.options.store.cloneSync(),
                  remoteManifest: structuredClone(state.remoteManifest),
                  heads: this.collectDeferredHeads(state),
                  cursor,
                  hasRemoteChanges: false,
                  hasManifestChanges: false
              }
            : await this.readRemoteChanges();

        if (remote.hasManifestChanges) {
            this.needsFullScan = true;
        }

        // 2. Scan disk (targeted when safe, full scan when needed).
        const revision = this.localEventRevision;
        const scan = await this.scanLocal(remote.state);
        this.assertRevision(revision);
        this.ignoredFiles = scan.ignoredFiles;

        // 3. Reconcile manifest/content and apply disk mutations if anything needs reconciliation.
        const needsReconcile =
            remote.hasRemoteChanges ||
            pendingRemoteWork ||
            remote.cursor !== cursor ||
            JSON.stringify(remote.state.inFlight) !==
                JSON.stringify(state.inFlight) ||
            scan.consumedEventIds.size > 0 ||
            this.hasUnsanitizedPaths(scan.state) ||
            hasPendingManifestReconciliation(
                scan.state,
                (path) => this.options.settings.isIgnored(path),
                scan.ignoredFiles
            );

        if (needsReconcile) {
            await this.reconcileAndApply(
                scan,
                remote.remoteManifest,
                remote.cursor,
                remote.heads,
                revision,
                false
            );
        } else {
            const checkpoint = this.options.service.historyCheckpoint;
            if (
                checkpoint !== undefined &&
                checkpoint !== scan.state.historyCheckpoint
            ) {
                scan.state.historyCheckpoint = checkpoint;
            }

            if (JSON.stringify(state) !== JSON.stringify(scan.state)) {
                await this.options.store.commitSync(
                    scan.state,
                    scan.consumedEventIds
                );
            }
        }

        if (this.stopped) {
            return false;
        }

        return this.uploadChanges(scan.snapshots, revision);
    }

    private async scanLocal(
        baseState: Readonly<SyncState>
    ): Promise<ScanResult> {
        if (
            this.hasFullScan &&
            !this.needsFullScan &&
            (baseState.pendingEvents?.length ?? 0) === 0
        ) {
            if (this.dirtyPaths.size === 0) {
                return {
                    state: structuredClone(baseState),
                    ignoredFiles: new Set(this.ignoredFiles),
                    snapshots: new Map(),
                    consumedEventIds: new Set()
                };
            }

            const paths = new Set(this.dirtyPaths);
            this.dirtyPaths.clear();
            let targeted: ScanResult | undefined = undefined;
            try {
                targeted = await this.scanner.scanTargeted(
                    baseState,
                    paths,
                    this.ignoredFiles
                );
            } catch (error) {
                for (const path of paths) {
                    this.dirtyPaths.add(path);
                }

                throw error;
            }

            if (targeted !== undefined) {
                return targeted;
            }

            for (const path of paths) {
                this.dirtyPaths.add(path);
            }
        }

        const paths = new Set(this.dirtyPaths);
        this.dirtyPaths.clear();
        this.needsFullScan = false;
        try {
            const full = await this.scanner.scanFull(baseState);
            this.hasFullScan = true;
            return full;
        } catch (error) {
            for (const path of paths) {
                this.dirtyPaths.add(path);
            }

            this.needsFullScan = true;
            throw error;
        }
    }

    private async readRemoteChanges(): Promise<FoldedRemoteResult> {
        const current = this.options.store.cloneSync();
        const { cursor } = current;
        if (cursor === undefined) {
            throw new Error(
                "Cannot fetch events before initializing the vault snapshot"
            );
        }

        let folded: FoldedRemoteResult = {
            state: current,
            remoteManifest: structuredClone(current.remoteManifest),
            heads: this.collectDeferredHeads(current),
            cursor,
            hasRemoteChanges: false,
            hasManifestChanges: false
        };

        let batch = await this.options.service.getEvents(folded.cursor);
        for (;;) {
            folded = foldRemoteEventBatch(
                folded,
                batch,
                (path) => this.options.settings.isIgnored(path),
                this.ignoredFiles
            );
            if (folded.cursor === batch.headEventId) {
                this.observeServerHead(folded.cursor);
                return folded;
            }

            batch = await this.options.service.getEvents(folded.cursor);
        }
    }

    private hasPendingLocalUploads(state: Readonly<SyncState>): boolean {
        const isIgnored = (path: RelativePath): boolean =>
            this.options.settings.isIgnored(path);
        for (const [id, doc] of Object.entries(state.docs)) {
            const remotePath = state.remoteManifest.entries[id];
            if (isDocExcluded(doc, remotePath, isIgnored, this.ignoredFiles)) {
                continue;
            }

            if (
                doc.path !== undefined &&
                doc.observedHash !== undefined &&
                doc.observedHash !== doc.baseContent?.hash &&
                !(
                    doc.remoteHead !== undefined &&
                    this.options.settings.isOversized(
                        doc.remoteHead.contentSize
                    )
                )
            ) {
                return true;
            }

            if (doc.path !== remotePath) {
                return true;
            }
        }

        return false;
    }

    private collectDeferredHeads(
        state: Readonly<SyncState>
    ): Record<DocumentId, ContentHead> {
        const heads: Record<DocumentId, ContentHead> = {};
        for (const [id, doc] of Object.entries(state.docs)) {
            if (doc.remoteHead !== undefined) {
                heads[id] = { ...doc.remoteHead };
            }
        }

        return heads;
    }

    private hasUnsanitizedPaths(state: Readonly<SyncState>): boolean {
        try {
            validateFileManifest(
                localFileManifestEntries(state),
                state.directories
            );
            return false;
        } catch {
            return true;
        }
    }

    private async reconcileAndApply(
        scan: ScanResult,
        remoteManifest: FileManifest,
        cursor: VaultUpdateId,
        heads: Readonly<Record<DocumentId, ContentHead>>,
        revision: number,
        isInitial: boolean
    ): Promise<void> {
        validateFileManifest(
            remoteManifest.entries,
            remoteManifest.directories
        );
        const beforeEntries = localFileManifestEntries(scan.state);
        const isIgnored = (path: RelativePath): boolean =>
            this.options.settings.isIgnored(path);

        let next: SyncState = structuredClone(scan.state);
        next.cursor = cursor;
        const checkpoint = this.options.service.historyCheckpoint;
        if (checkpoint !== undefined) {
            next.historyCheckpoint = checkpoint;
        }

        if (
            remoteManifest.fileManifestId >= next.remoteManifest.fileManifestId
        ) {
            next = reconcileManifest(
                next,
                remoteManifest,
                isIgnored,
                scan.ignoredFiles
            );
        }

        for (const [id, head] of Object.entries(heads)) {
            const doc = (next.docs[id] ??= {});
            if (
                doc.remoteHead === undefined ||
                head.vaultUpdateId > doc.remoteHead.vaultUpdateId
            ) {
                doc.remoteHead = selectContentHead(head);
            }
        }

        const plannedWrites: Record<DocumentId, PlannedContentWrite> = {};
        for (const [id, doc] of Object.entries(next.docs)) {
            if (doc.path === undefined) {
                continue;
            }

            const remotePath = next.remoteManifest.entries[id];
            const currentPath = scan.state.docs[id]?.path;
            const excluded = isDocExcluded(
                doc,
                remotePath,
                isIgnored,
                scan.ignoredFiles
            );
            const result = await this.content.planDownload({
                documentId: id,
                path: doc.path,
                currentPath,
                doc,
                published: remotePath !== undefined,
                excluded,
                preRead:
                    currentPath !== undefined
                        ? scan.snapshots.get(currentPath)
                        : undefined
            });
            next.docs[id] = result.doc;
            if (result.write) {
                plannedWrites[id] = result.write;
            }
        }

        // First commit scanned local state if this is bootstrap or we consumed local events
        // before applying disk mutations, so interrupted applies never lose local identities.
        if (
            isInitial ||
            scan.consumedEventIds.size > 0 ||
            JSON.stringify(scan.state.docs) !==
                JSON.stringify(this.options.store.state.docs)
        ) {
            this.assertRevision(revision);
            await this.options.store.commitSync(
                scan.state,
                scan.consumedEventIds
            );
        }

        await applyFilePlan(
            {
                fs: this.options.fs,
                store: this.options.store,
                serverConfig: this.options.serverConfig,
                isProtectedFile: (path, size) =>
                    this.options.settings.isIgnored(path) ||
                    this.options.settings.isOversized(size),
                onPathsChanged: this.options.onPathsChanged,
                onPathMutated: (path) => {
                    this.scanner.invalidatePath(path);
                    scan.snapshots.delete(path);
                }
            },
            {
                target: next,
                writes: plannedWrites,
                assertRevision: () => {
                    this.assertRevision(revision);
                },
                skipCommitIfUnchanged: true
            }
        );

        this.options.history.recordManifestApplication(
            beforeEntries,
            localFileManifestEntries(this.options.store.state),
            plannedWrites,
            "Remote change applied"
        );
    }

    private async uploadChanges(
        preReadSnapshots: ReadonlyMap<RelativePath, HashedSnapshot>,
        revision: number
    ): Promise<boolean> {
        const isIgnored = (path: RelativePath): boolean =>
            this.options.settings.isIgnored(path);
        const next = this.options.store.cloneSync();
        let uncommittedProgress = false;

        // 1. Batch-upload all dirty eligible content documents before publishing manifest.
        for (const [id, doc] of Object.entries(next.docs)) {
            if (this.stopped) {
                if (uncommittedProgress) {
                    await this.options.store.commitSync(next);
                }

                return false;
            }

            this.assertRevision(revision);

            const { path } = doc;
            if (path === undefined || doc.observedHash === undefined) {
                continue;
            }

            const remotePath = next.remoteManifest.entries[id];
            if (isDocExcluded(doc, remotePath, isIgnored, this.ignoredFiles)) {
                continue;
            }

            if (
                doc.remoteHead !== undefined &&
                this.options.settings.isOversized(doc.remoteHead.contentSize)
            ) {
                continue;
            }

            if (doc.observedHash === doc.baseContent?.hash) {
                continue;
            }

            const preRead = preReadSnapshots.get(path);
            let snapshot =
                preRead !== undefined && preRead.hash === doc.observedHash
                    ? preRead
                    : undefined;
            if (snapshot === undefined) {
                const raw = await this.options.fs.read(path);
                if (!raw) {
                    continue;
                }

                snapshot = await toHashedSnapshot(raw);
            }

            if (
                this.options.settings.isOversized(snapshot.content.length) ||
                doc.baseContent?.hash === snapshot.hash
            ) {
                continue;
            }

            const payload = await this.content.createUploadPayload(
                path,
                doc.baseContent?.version,
                snapshot
            );
            this.assertRevision(revision);

            const requestId = uuid();
            const parentVersionId = doc.baseContent?.version ?? null;
            next.inFlight ??= {};
            next.inFlight.content ??= {};
            const existing = next.inFlight.content[id];
            const priorAttempts =
                existing?.parentVersion === parentVersionId
                    ? existing.attempts
                    : [];
            next.inFlight.content[id] = {
                parentVersion: parentVersionId,
                attempts: [...priorAttempts, { requestId, hash: snapshot.hash }]
            };
            if (this.options.service.historyCheckpoint !== undefined) {
                next.historyCheckpoint = this.options.service.historyCheckpoint;
            }

            // Persist tiny ~100B receipt (coalescing previous file's Accepted base).
            await this.options.store.commitSync(next);
            uncommittedProgress = false;

            const reply = await this.sendWithErrorHistory(path, async () =>
                this.options.service.putFileContent(id, {
                    requestId,
                    parentVersionId,
                    content: payload
                })
            );

            if (this.options.service.historyCheckpoint !== undefined) {
                next.historyCheckpoint = this.options.service.historyCheckpoint;
            }

            if (reply.type === UpdateResponseType.StaleBase) {
                this.observeServerHead(reply.vaultUpdateId);
                doc.remoteHead = selectContentHead(reply);
                await this.options.store.commitSync(next);
                return true;
            }

            this.observeServerHead(reply.vaultUpdateId);
            doc.baseContent = {
                version: reply.vaultUpdateId,
                hash: snapshot.hash
            };
            doc.observedHash = snapshot.hash;
            delete doc.remoteHead;
            delete doc.recoveryHash;
            Reflect.deleteProperty(next.inFlight.content, id);

            await this.content.cacheContent(
                reply.vaultUpdateId,
                path,
                snapshot.content
            );
            this.options.history.addHistoryEntry({
                status: SyncStatus.SUCCESS,
                message: "Content committed",
                details: { type: SyncType.UPDATE, relativePath: path },
                author: reply.userId,
                timestamp: new Date(reply.updatedDate)
            });

            if (
                next.cursor !== undefined &&
                reply.vaultUpdateId === next.cursor + 1
            ) {
                next.cursor = reply.vaultUpdateId;
                uncommittedProgress = true;
            } else {
                // Another client committed concurrently; commit and pull their events.
                await this.options.store.commitSync(next);
                return true;
            }
        }

        if (next.inFlight?.content !== undefined) {
            if (Object.keys(next.inFlight.content).length > 0) {
                uncommittedProgress = true;
            }

            delete next.inFlight.content;
        }

        if (this.stopped) {
            if (uncommittedProgress) {
                await this.options.store.commitSync(next);
            }

            return false;
        }

        this.assertRevision(revision);

        // 2. Upload compact manifest delta (files + explicit directories).
        const plan = buildUploadManifest(next, this.ignoredFiles, isIgnored);

        // If any non-excluded local path doesn't match the conflict-resolved upload path
        // (e.g. after FileRenamer relocated an occupant), materialize those renames locally first.
        const relocalized: SyncState = structuredClone(next);
        let needsLocalRename = false;
        for (const [id, resolvedPath] of Object.entries(plan.entries)) {
            const doc = relocalized.docs[id];
            if (
                doc?.path !== undefined &&
                !isDocExcluded(
                    doc,
                    relocalized.remoteManifest.entries[id],
                    isIgnored,
                    this.ignoredFiles
                ) &&
                doc.path !== resolvedPath
            ) {
                doc.path = resolvedPath;
                needsLocalRename = true;
            }
        }

        if (needsLocalRename) {
            if (uncommittedProgress) {
                await this.options.store.commitSync(next);
            }

            await applyFilePlan(
                {
                    fs: this.options.fs,
                    store: this.options.store,
                    serverConfig: this.options.serverConfig,
                    isProtectedFile: (path, size) =>
                        this.options.settings.isIgnored(path) ||
                        this.options.settings.isOversized(size),
                    onPathsChanged: this.options.onPathsChanged,
                    onPathMutated: (path) => {
                        this.scanner.invalidatePath(path);
                    }
                },
                {
                    target: relocalized,
                    writes: {},
                    assertRevision: () => {
                        this.assertRevision(revision);
                    }
                }
            );
            this.needsFullScan = true;
            return true;
        }

        const hasEntryChanges = Object.keys(plan.changes).length > 0;
        const hasDirChanges = Object.keys(plan.directoryChanges).length > 0;
        if (!hasEntryChanges && !hasDirChanges) {
            if (next.inFlight?.manifest !== undefined) {
                delete next.inFlight.manifest;
                uncommittedProgress = true;
            }

            if (uncommittedProgress) {
                await this.options.store.commitSync(next);
            }

            return false;
        }

        const requestId = uuid();
        const parentFileManifestId = next.remoteManifest.fileManifestId;
        next.inFlight ??= {};
        const priorManifestAttempts =
            next.inFlight.manifest?.parentManifestId === parentFileManifestId
                ? next.inFlight.manifest.attempts
                : [];
        next.inFlight.manifest = {
            parentManifestId: parentFileManifestId,
            attempts: [...priorManifestAttempts, { requestId }]
        };
        if (this.options.service.historyCheckpoint !== undefined) {
            next.historyCheckpoint = this.options.service.historyCheckpoint;
        }

        await this.options.store.commitSync(next);

        const pushRequest = {
            requestId,
            parentFileManifestId,
            changes: plan.changes,
            ...(hasDirChanges
                ? { directoryChanges: plan.directoryChanges }
                : {})
        };
        const reply = await this.sendWithErrorHistory(
            "File manifest",
            async () => this.options.service.pushFileManifest(pushRequest)
        );

        if (this.options.service.historyCheckpoint !== undefined) {
            next.historyCheckpoint = this.options.service.historyCheckpoint;
        }

        if (reply.type === UpdateResponseType.StaleBase) {
            this.observeServerHead(reply.fileManifestId);
            await this.options.store.commitSync(next);
            return true;
        }

        this.observeServerHead(reply.fileManifestId);
        const beforeManifestEntries = { ...next.remoteManifest.entries };
        next.remoteManifest = applyManifestUpdate(
            next.remoteManifest,
            pushRequest,
            reply.fileManifestId
        );
        for (const [id, path] of Object.entries(plan.changes)) {
            const doc = next.docs[id];
            if (path === null) {
                if (doc) {
                    delete doc.basePath;
                }
            } else {
                (next.docs[id] ??= {}).basePath = path;
            }
        }

        delete next.inFlight.manifest;
        const contiguous =
            next.cursor !== undefined &&
            reply.fileManifestId === next.cursor + 1;
        if (contiguous) {
            next.cursor = reply.fileManifestId;
        }

        await this.options.store.commitSync(next);
        this.options.history.recordManifestApplication(
            beforeManifestEntries,
            next.remoteManifest.entries,
            {},
            "File manifest change committed"
        );
        return !contiguous;
    }

    private async sendWithErrorHistory<T>(
        label: string,
        send: () => Promise<T>
    ): Promise<T> {
        try {
            return await send();
        } catch (error) {
            if (error instanceof PermanentSyncError) {
                this.options.history.addHistoryEntry({
                    status: SyncStatus.ERROR,
                    message: error.message,
                    details: { type: SyncType.SKIPPED, relativePath: label }
                });
            }

            throw error;
        }
    }

    private async recoverServerHistory(): Promise<void> {
        this.options.contentCache.reset();
        this.scanner.invalidateAll();
        this.hasFullScan = false;
        this.needsFullScan = true;
        this.wsHeadEventId = undefined;

        const revision = this.localEventRevision;
        const scan = await this.scanner.scanFull(this.options.store.state);
        this.assertRevision(revision);
        await this.options.store.commitSync(scan.state, scan.consumedEventIds);
        this.ignoredFiles = scan.ignoredFiles;

        const previous = this.options.store.state;
        const observations: Record<DocumentId, HistoryRecoveryObservation> = {};
        for (const [id, doc] of Object.entries(previous.docs)) {
            if (doc.path === undefined) {
                continue;
            }

            const info = await this.options.fs.stat(doc.path);
            if (info?.kind !== FileKind.File) {
                observations[id] = { type: "missing" };
            } else if (
                this.options.settings.isIgnored(doc.path) ||
                this.options.settings.isOversized(info.size)
            ) {
                observations[id] = { type: "protected" };
            } else {
                const raw = await this.options.fs.read(doc.path);
                if (!raw) {
                    throw new LocalChangesDuringReconciliation();
                }

                const snapshot = await toHashedSnapshot(raw);
                observations[id] = { type: "present", hash: snapshot.hash };
            }
        }

        this.assertRevision(revision);
        this.options.service.resetHistory();
        await this.options.store.commitSync(
            recoverHistoryState(previous, observations, uuid)
        );
    }
}
