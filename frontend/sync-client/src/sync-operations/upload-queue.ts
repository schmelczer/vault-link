import { SyncEventType, UpdateResponseType } from "../services/protocol-types";
import { v4 as uuid } from "uuid";
import type {
    Database,
    PendingRequest,
    RelativePath
} from "../persistence/database";
import type { Settings } from "../persistence/settings";
import type { SyncService } from "../services/sync-service";
import type { FilePlanExecutor } from "../file-operations/file-plan-executor";
import type { FileManifest } from "../services/types/FileManifest";
import { PermanentSyncError } from "../errors/errors";
import {
    SyncStatus,
    SyncType,
    type SyncHistory
} from "../tracing/sync-history";
import type { ContentSync } from "./content-sync";
import { selectContentHead } from "./content-sync";
import {
    buildUploadManifest,
    haveSameEntries,
    validateFileManifest
} from "./file-manifest";
import type { RemoteApplicationOptions } from "./remote-changes";
import type { LocalEventJournal } from "./local-event-journal";

// Save exact requests before sending, and retire them only after applying an acknowledgement.
export class UploadQueue {
    public constructor(
        private readonly database: Database,
        private readonly settings: Settings,
        private readonly service: SyncService,
        private readonly files: FilePlanExecutor,
        private readonly content: ContentSync,
        private readonly history: SyncHistory,
        private readonly applyRemoteChanges: (
            manifest: FileManifest,
            options: RemoteApplicationOptions
        ) => Promise<void>,
        private readonly localEvents: LocalEventJournal
    ) {}

    public async persistNextUpload(
        ignoredFiles: ReadonlySet<RelativePath>,
        planningLocalEventRevision: number
    ): Promise<boolean> {
        if (
            await this.persistNextContentUpload(
                ignoredFiles,
                planningLocalEventRevision
            )
        ) {
            return true;
        }

        const entries = buildUploadManifest(this.database.state, ignoredFiles);
        validateFileManifest(entries);
        if (
            !haveSameEntries(
                entries,
                this.database.state.parentFileManifest.entries
            )
        ) {
            this.localEvents.assertRevision(planningLocalEventRevision);
            await this.database.commit({
                ...this.database.cloneState(),
                pending: {
                    type: SyncEventType.FileManifest,
                    request: {
                        requestId: uuid(),
                        parentFileManifestId:
                            this.database.state.parentFileManifest
                                .fileManifestId,
                        entries
                    }
                }
            });
            return true;
        }

        return false;
    }

    public async retryRejectedRequests(): Promise<void> {
        await this.database.reloadFromSave();
        const next = this.database.cloneState();
        if (next.pending?.rejection === undefined) {
            return;
        }

        delete next.pending.rejection;
        await this.database.commit(next);
    }

    public async completePendingUpload(): Promise<void> {
        const { pending } = this.database.state;
        if (!pending) {
            return;
        }

        // Interrupted application retries this exact saved request and receives
        // its original acknowledgement, even if the server has advanced since.
        if (pending.type === SyncEventType.FileManifest) {
            await this.completeManifestUpload(pending);
        } else {
            await this.completeContentUpload(pending);
        }
    }

    private async persistNextContentUpload(
        ignoredFiles: ReadonlySet<RelativePath>,
        planningLocalEventRevision: number
    ): Promise<boolean> {
        for (const [id, path] of Object.entries(
            this.database.state.actualFileManifest
        )) {
            if (
                this.settings.isIgnored(path) ||
                this.database.state.excluded?.[id] !== undefined ||
                this.database.state.documents[id]?.observedHash === undefined ||
                ignoredFiles.has(path) ||
                this.settings.isOversized(
                    this.database.state.documents[id].remote?.contentSize ?? 0
                )
            ) {
                continue;
            }

            const snapshot = await this.files.readSnapshot(path);
            if (
                !snapshot ||
                this.settings.isOversized(snapshot.content.length)
            ) {
                continue;
            }

            const { base } = this.database.state.documents[id];
            if (base?.hash === snapshot.hash) {
                continue;
            }

            const content = await this.content.createUploadPayload(
                path,
                base?.vaultUpdateId ?? undefined,
                snapshot
            );
            this.localEvents.assertRevision(planningLocalEventRevision);
            await this.database.commit({
                ...this.database.cloneState(),
                pending: {
                    type: SyncEventType.Content,
                    documentId: id,
                    hash: snapshot.hash,
                    request: {
                        requestId: uuid(),
                        parentVersionId: base?.vaultUpdateId ?? null,
                        content
                    }
                }
            });
            return true;
        }

        return false;
    }

    private async completeManifestUpload(
        pending: Extract<PendingRequest, { type: SyncEventType.FileManifest }>
    ): Promise<void> {
        const response = await this.sendPersistedRequest(pending, async () =>
            this.service.pushFileManifest(pending.request)
        );
        if (response.type === UpdateResponseType.StaleBase) {
            await this.applyRemoteChanges(response, { clearPending: true });
        } else {
            const next = this.database.cloneState();
            next.parentFileManifest = {
                fileManifestId: response.fileManifestId,
                entries: pending.request.entries
            };
            delete next.pending;
            const previous = this.database.state.parentFileManifest.entries;
            await this.database.commit(next);
            this.history.recordManifestApplication(
                previous,
                next.parentFileManifest.entries,
                {},
                "File manifest change committed"
            );
        }
    }

    private async completeContentUpload(
        pending: Extract<PendingRequest, { type: SyncEventType.Content }>
    ): Promise<void> {
        const response = await this.sendPersistedRequest(pending, async () =>
            this.service.putFileContent(pending.documentId, pending.request)
        );
        if (response.type === UpdateResponseType.StaleBase) {
            await this.applyRemoteChanges(
                this.database.state.parentFileManifest,
                {
                    clearPending: true,
                    heads: {
                        [pending.documentId]: selectContentHead(response)
                    }
                }
            );
        } else {
            const next = this.database.cloneState();
            const doc = (next.documents[pending.documentId] ??= {});
            doc.base = {
                vaultUpdateId: response.vaultUpdateId,
                hash: pending.hash
            };
            delete doc.remote;
            delete next.pending;
            await this.database.commit(next);
            await this.content.cacheAcceptedUpload(
                pending,
                response.vaultUpdateId
            );
            this.history.addHistoryEntry({
                status: SyncStatus.SUCCESS,
                message: "Content committed",
                details: {
                    type: SyncType.UPDATE,
                    relativePath:
                        next.actualFileManifest[pending.documentId] ??
                        pending.documentId
                },
                author: response.userId,
                timestamp: new Date(response.updatedDate)
            });
        }
    }

    private async sendPersistedRequest<T>(
        pending: PendingRequest,
        send: () => Promise<T>
    ): Promise<T> {
        if (pending.rejection !== undefined) {
            throw new PermanentSyncError(pending.rejection);
        }

        try {
            return await send();
        } catch (error) {
            if (!(error instanceof PermanentSyncError)) {
                throw error;
            }

            // Keep the exact request: an earlier attempt may have committed even
            // though this retry was rejected. Resolve it before observing new bases.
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
            throw error;
        }
    }
}
