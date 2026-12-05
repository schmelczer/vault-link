import { v4 as uuid } from "uuid";
import type {
    Database,
    DocumentId,
    RelativePath,
    PendingRequest
} from "../persistence/database";
import type { Settings } from "../persistence/settings";
import type { SyncService } from "../services/sync-service";
import type { ServerConfig } from "../services/server-config";
import type { FileApplication } from "../file-operations/file-application";
import type { PlannedContentWrite } from "../file-operations/file-plan";
import type { FileManifest } from "../services/types/FileManifest";
import type { VaultSnapshot } from "../services/types/VaultSnapshot";
import type { EventBatch } from "../services/types/EventBatch";
import { FileKind } from "../file-operations/filesystem-operations";
import { SyncEventType } from "../services/protocol-types";
import {
    PermanentSyncError,
    LocalChangesDuringReconciliation
} from "../errors/errors";
import {
    SyncStatus,
    SyncType,
    type SyncHistory
} from "../tracing/sync-history";
import type { FixedSizeDocumentCache } from "../utils/data-structures/fix-sized-cache";
import type { LocalEventJournal } from "./local-event-journal";
import { ContentSync, selectContentHead } from "./content-sync";
import { LocalFileScanner } from "./scan";
import {
    RemoteHistoryReader,
    type RemoteApplicationOptions,
    type RemoteChanges
} from "./remote-changes";
import { UploadQueue } from "./upload-queue";
import { applyUploadReply, type UploadReply } from "./upload-state";
import {
    reconcileFileManifest,
    buildUploadManifest,
    resolvePaths,
    haveSameEntries,
    validateFileManifest
} from "./file-manifest";
import {
    recoverHistoryState,
    type HistoryRecoveryObservation
} from "./history-recovery";
import { isDocumentUpToDate } from "./document-status";

export interface SyncEngineOptions {
    database: Database;
    settings: Settings;
    service: SyncService;
    files: FileApplication;
    serverConfig: ServerConfig;
    history: SyncHistory;
    contentCache: FixedSizeDocumentCache;
    localEvents: LocalEventJournal;
}

// One attempt's ordered protocol; scheduling and host notifications live outside.
export class SyncEngine {
    public readonly content: ContentSync;
    private readonly uploads: UploadQueue;
    private readonly scanner: LocalFileScanner;
    private readonly remoteHistory: RemoteHistoryReader;
    private ignoredFiles = new Set<RelativePath>();
    private hasScanned = false;
    private readonly database: Database;
    private readonly settings: Settings;
    private readonly service: SyncService;
    private readonly files: FileApplication;
    private readonly serverConfig: ServerConfig;
    private readonly history: SyncHistory;
    private readonly contentCache: FixedSizeDocumentCache;
    private readonly localEvents: LocalEventJournal;

    public constructor(options: SyncEngineOptions) {
        const {
            database,
            settings,
            service,
            files,
            serverConfig,
            history,
            contentCache,
            localEvents
        } = options;
        this.database = database;
        this.settings = settings;
        this.service = service;
        this.files = files;
        this.serverConfig = serverConfig;
        this.history = history;
        this.contentCache = contentCache;
        this.localEvents = localEvents;
        this.content = new ContentSync(
            database,
            settings,
            service,
            files,
            serverConfig,
            contentCache
        );
        this.uploads = new UploadQueue(settings, service, files, this.content);
        this.scanner = new LocalFileScanner(
            database,
            localEvents,
            files,
            settings
        );
        this.remoteHistory = new RemoteHistoryReader(service);
    }

    public get isInitialized(): boolean {
        return this.database.state.lastSeenUpdateId !== undefined;
    }

    public invalidateObservation(): void {
        this.hasScanned = false;
    }

    public isDocumentUpToDate(path: RelativePath): boolean {
        return isDocumentUpToDate(this.database.state, path, {
            hasScanned: this.hasScanned,
            pendingPaths: this.localEvents.pendingPaths,
            ignoredFiles: this.ignoredFiles,
            isIgnored: (candidate) => this.settings.isIgnored(candidate)
        });
    }

    public async reloadLocalState(): Promise<void> {
        await this.localEvents.flush();
        await this.database.reloadFromSave();
    }

    public async initialize(): Promise<void> {
        await this.reloadLocalState();
        this.assertNoRejection();
        if (!this.isInitialized) {
            await this.service.resetHistory();
        }

        await this.serverConfig.getConfig();
        if (!this.isInitialized) {
            await this.initializeFromServerSnapshot();
        }
    }

    public async initializeFromServerSnapshot(): Promise<void> {
        const snapshot = await this.service.getVaultSnapshot();
        await this.applyRemoteChanges(snapshot.fileManifest, {
            cursor: snapshot.headEventId,
            initial: snapshot
        });
    }

    // Resolve unknown upload outcomes before observing any newer remote base.
    public async synchronizePass(shouldStop: () => boolean): Promise<boolean> {
        await this.completePendingUpload();
        const remote = await this.readRemoteChanges();
        await this.applyRemoteChanges(remote.manifest, remote);
        if (shouldStop() || !(await this.prepareNextUpload())) {
            return false;
        }

        await this.completePendingUpload();
        return true;
    }

    public assertNoRejection(): void {
        const rejection = this.database.state.pending?.rejection;
        if (rejection !== undefined) {
            throw new PermanentSyncError(rejection);
        }
    }

    public async retryRejectedRequests(): Promise<void> {
        await this.database.reloadFromSave();
        const next = this.database.cloneState();
        if (next.pending?.rejection !== undefined) {
            delete next.pending.rejection;
            await this.database.commit(next);
        }
    }

    public async readRemoteChanges(
        firstBatch?: EventBatch
    ): Promise<RemoteChanges> {
        const {
            lastSeenUpdateId: cursor,
            parentFileManifest: manifest,
            documents
        } = this.database.state;
        if (cursor === undefined) {
            throw new Error(
                "Cannot fetch events before initializing the vault snapshot"
            );
        }

        const heads = Object.fromEntries(
            Object.entries(documents).flatMap(([id, doc]) =>
                doc.remote ? [[id, doc.remote]] : []
            )
        );
        return this.remoteHistory.read({ manifest, cursor, heads }, firstBatch);
    }

    public async applyEventBatch(batch: EventBatch): Promise<void> {
        const remote = await this.readRemoteChanges(batch);
        await this.applyRemoteChanges(remote.manifest, remote);
    }

    public async refreshLocalFiles(initial?: VaultSnapshot): Promise<void> {
        await this.localEvents.flush();
        const hadChanges = this.localEvents.entries.length > 0;
        const scan = await this.scanner.scan(initial);
        await this.database.commit({ ...this.database.state, ...scan.files });
        this.scanner.acknowledgeScan(scan);
        this.ignoredFiles = scan.ignoredFiles;
        this.hasScanned = true;
        if (hadChanges) {
            await this.localEvents.saveRemainingEvents();
        }
    }

    public async recoverServerHistory(): Promise<void> {
        this.contentCache.reset();
        this.hasScanned = false;
        await this.refreshLocalFiles();
        const { revision } = this.localEvents;
        const previous = this.database.state;
        const observations: Record<DocumentId, HistoryRecoveryObservation> = {};
        for (const [id, path] of Object.entries(previous.actualFileManifest)) {
            const info = await this.files.fs.stat(path);
            if (info?.kind !== FileKind.File) {
                observations[id] = { type: "missing" };
            } else if (
                this.settings.isIgnored(path) ||
                this.settings.isOversized(info.size)
            ) {
                observations[id] = { type: "protected" };
            } else {
                const snapshot = await this.files.readSnapshot(path);
                if (!snapshot) {
                    throw new LocalChangesDuringReconciliation();
                }

                observations[id] = { type: "present", hash: snapshot.hash };
            }
        }

        this.localEvents.assertRevision(revision);
        await this.database.commit(
            recoverHistoryState(previous, observations, uuid)
        );
    }

    public async completePendingUpload(): Promise<void> {
        const { pending } = this.database.state;
        if (!pending) {
            return;
        }

        const reply = await this.sendPendingUpload(pending);

        const transition = applyUploadReply(this.database.state, reply);
        if (transition.type === "stale") {
            await this.applyRemoteChanges(
                transition.manifest,
                transition.options
            );
            return;
        }

        const before = this.database.state.parentFileManifest.entries;
        await this.database.commit(transition.state);
        if (reply.type === SyncEventType.Content) {
            await this.content.cacheAcceptedUpload(
                reply.pending,
                reply.response.vaultUpdateId
            );
            this.history.addHistoryEntry({
                status: SyncStatus.SUCCESS,
                message: "Content committed",
                details: {
                    type: SyncType.UPDATE,
                    relativePath:
                        transition.state.actualFileManifest[
                            reply.pending.documentId
                        ] ?? reply.pending.documentId
                },
                author: reply.response.userId,
                timestamp: new Date(reply.response.updatedDate)
            });
        } else {
            this.history.recordManifestApplication(
                before,
                transition.state.parentFileManifest.entries,
                {},
                "File manifest change committed"
            );
        }
    }

    public async prepareNextUpload(): Promise<boolean> {
        if (this.database.state.pending !== undefined) {
            return false;
        }

        const revision = await this.prepareUploadPaths();
        const pending = await this.uploads.prepareNextUpload(
            this.database.state,
            this.ignoredFiles
        );
        if (!pending) {
            return false;
        }

        this.localEvents.assertRevision(revision);
        await this.database.commit({ ...this.database.cloneState(), pending });
        return true;
    }

    public async applyRemoteChanges(
        remote: FileManifest,
        {
            cursor,
            initial,
            clearPending = false,
            heads
        }: RemoteApplicationOptions = {}
    ): Promise<void> {
        validateFileManifest(remote.entries);
        await this.refreshLocalFiles(initial);
        const before = { ...this.database.state.actualFileManifest };
        const planningLocalEventRevision = this.localEvents.revision;
        let next = this.database.cloneState();
        if (cursor !== undefined) {
            next.lastSeenUpdateId = cursor;
        }

        if (clearPending) {
            delete next.pending;
        }

        if (remote.fileManifestId < next.parentFileManifest.fileManifestId) {
            await this.database.commit(next);
            return;
        }

        next = {
            ...next,
            ...reconcileFileManifest(
                next,
                remote,
                (path) => this.settings.isIgnored(path),
                this.ignoredFiles
            )
        };
        for (const [id, head] of Object.entries(heads ?? {})) {
            (next.documents[id] ??= {}).remote = head;
        }

        if (initial) {
            for (const head of initial.documents) {
                (next.documents[head.documentId] ??= {}).remote =
                    selectContentHead(head);
            }
        }

        const plannedWrites: Record<DocumentId, PlannedContentWrite> = {};
        for (const [id, path] of Object.entries(next.actualFileManifest)) {
            const result = await this.content.planDownload({
                documentId: id,
                path,
                currentPath: this.database.state.actualFileManifest[id],
                document: next.documents[id],
                published: next.parentFileManifest.entries[id] !== undefined,
                excluded: next.excluded?.[id] !== undefined
            });
            next.documents[id] = result.document;
            if (result.write) {
                plannedWrites[id] = result.write;
            }
        }

        await this.files.executeFilePlan(
            next,
            plannedWrites,
            this.localEvents,
            planningLocalEventRevision
        );
        this.history.recordManifestApplication(
            before,
            this.database.state.actualFileManifest,
            plannedWrites,
            "Remote change applied"
        );
    }

    private async sendPendingUpload(
        pending: PendingRequest
    ): Promise<UploadReply> {
        try {
            return await this.uploads.send(pending);
        } catch (error) {
            if (
                error instanceof PermanentSyncError &&
                pending.rejection === undefined
            ) {
                await this.database.commit({
                    ...this.database.cloneState(),
                    pending: { ...pending, rejection: error.message }
                });
                this.history.addHistoryEntry({
                    status: SyncStatus.ERROR,
                    message: error.message,
                    details: {
                        type: SyncType.SKIPPED,
                        relativePath:
                            pending.type === SyncEventType.Content
                                ? (this.database.state.actualFileManifest[
                                      pending.documentId
                                  ] ?? pending.documentId)
                                : "File manifest"
                    }
                });
            }

            throw error;
        }
    }

    private async prepareUploadPaths(): Promise<number> {
        let planningLocalEventRevision = this.localEvents.revision;
        const canonical = resolvePaths(
            this.database.state.actualFileManifest,
            this.database.state.parentFileManifest.entries,
            Object.keys(this.database.state.excluded ?? {}),
            [...this.ignoredFiles]
        );
        if (
            !haveSameEntries(canonical, this.database.state.actualFileManifest)
        ) {
            await this.files.executeFilePlan(
                {
                    ...this.database.cloneState(),
                    actualFileManifest: canonical
                },
                {},
                this.localEvents,
                planningLocalEventRevision
            );
            await this.refreshLocalFiles();
            planningLocalEventRevision = this.localEvents.revision;
        }

        // Resolve the map after restoring excluded server paths, then make
        // those allocations visible locally before submitting a manifest.
        const submitted = buildUploadManifest(
            this.database.state,
            this.ignoredFiles
        );
        const local = { ...this.database.state.actualFileManifest };
        for (const [id, path] of Object.entries(submitted)) {
            if (this.database.state.excluded?.[id] === undefined) {
                local[id] = path;
            }
        }

        if (!haveSameEntries(local, this.database.state.actualFileManifest)) {
            await this.files.executeFilePlan(
                { ...this.database.cloneState(), actualFileManifest: local },
                {},
                this.localEvents,
                planningLocalEventRevision
            );
            await this.refreshLocalFiles();
            planningLocalEventRevision = this.localEvents.revision;
        }

        return planningLocalEventRevision;
    }
}
