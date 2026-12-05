import { SyncEventType } from "../services/protocol-types";
import { v4 as uuid } from "uuid";
import type {
    PendingRequest,
    RelativePath,
    StoredDatabase
} from "../persistence/database";
import type { Settings } from "../persistence/settings";
import type { SyncService } from "../services/sync-service";
import type { FileApplication } from "../file-operations/file-application";
import { PermanentSyncError } from "../errors/errors";
import type { ContentSync } from "./content-sync";
import {
    buildUploadManifest,
    haveSameEntries,
    validateFileManifest
} from "./file-manifest";
import {
    selectContentUploadCandidates,
    type UploadReply
} from "./upload-state";

/** Materialize exact requests and send them; the engine owns persistence and replies. */
export class UploadQueue {
    public constructor(
        private readonly settings: Pick<Settings, "isIgnored" | "isOversized">,
        private readonly service: Pick<
            SyncService,
            "pushFileManifest" | "putFileContent"
        >,
        private readonly files: Pick<FileApplication, "readSnapshot">,
        private readonly content: Pick<ContentSync, "createUploadPayload">
    ) {}

    public async prepareNextUpload(
        state: Readonly<StoredDatabase>,
        ignoredFiles: ReadonlySet<RelativePath>
    ): Promise<PendingRequest | undefined> {
        if (state.pending !== undefined) {
            return undefined;
        }

        const blockedPaths = new Set(ignoredFiles);
        for (const path of Object.values(state.actualFileManifest)) {
            if (this.settings.isIgnored(path)) {
                blockedPaths.add(path);
            }
        }

        const oversizedRemoteIds = new Set(
            Object.entries(state.documents)
                .filter(([, document]) =>
                    this.settings.isOversized(document.remote?.contentSize ?? 0)
                )
                .map(([id]) => id)
        );
        for (const { documentId, path, base } of selectContentUploadCandidates(
            state,
            blockedPaths,
            oversizedRemoteIds
        )) {
            const snapshot = await this.files.readSnapshot(path);
            if (
                !snapshot ||
                this.settings.isOversized(snapshot.content.length) ||
                base?.hash === snapshot.hash
            ) {
                continue;
            }

            const content = await this.content.createUploadPayload(
                path,
                base?.vaultUpdateId ?? undefined,
                snapshot
            );
            return {
                type: SyncEventType.Content,
                documentId,
                hash: snapshot.hash,
                request: {
                    requestId: uuid(),
                    parentVersionId: base?.vaultUpdateId ?? null,
                    content
                }
            };
        }

        const entries = buildUploadManifest(state, ignoredFiles);
        validateFileManifest(entries);
        if (haveSameEntries(entries, state.parentFileManifest.entries)) {
            return undefined;
        }

        return {
            type: SyncEventType.FileManifest,
            request: {
                requestId: uuid(),
                parentFileManifestId: state.parentFileManifest.fileManifestId,
                entries
            }
        };
    }

    public async send(pending: PendingRequest): Promise<UploadReply> {
        if (pending.rejection !== undefined) {
            throw new PermanentSyncError(pending.rejection);
        }

        if (pending.type === SyncEventType.Content) {
            return {
                type: SyncEventType.Content,
                pending,
                response: await this.service.putFileContent(
                    pending.documentId,
                    pending.request
                )
            };
        }

        return {
            type: SyncEventType.FileManifest,
            pending,
            response: await this.service.pushFileManifest(pending.request)
        };
    }
}
