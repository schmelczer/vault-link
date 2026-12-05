import { SyncEventType } from "../services/protocol-types";
import type { VaultSnapshot } from "../services/types/VaultSnapshot";
import type {
    Database,
    DocumentId,
    ContentHead,
    VaultUpdateId
} from "../persistence/database";
import type { SyncService } from "../services/sync-service";
import type { EventBatch } from "../services/types/EventBatch";
import type { FileManifest } from "../services/types/FileManifest";
import { PermanentSyncError } from "../errors/errors";
import { selectContentHead } from "./content-sync";

export interface RemoteChanges {
    manifest: FileManifest;
    cursor: VaultUpdateId;
    heads: Record<DocumentId, ContentHead>;
}

// Fetch and validate the complete event stream before applying any changes.
export class RemoteHistoryReader {
    public constructor(
        private readonly database: Database,
        private readonly service: Pick<SyncService, "getEvents">
    ) {}

    /** Read from the incorporated cursor, optionally starting with a fetched page. */
    public async read(firstBatch?: EventBatch): Promise<RemoteChanges> {
        const database = this.database.state;
        let cursor = database.lastSeenUpdateId;
        if (cursor === undefined) {
            throw new Error(
                "Cannot fetch events before initializing the vault snapshot"
            );
        }

        let batch = firstBatch ?? (await this.service.getEvents(cursor));
        let manifest = database.parentFileManifest;
        const heads: Record<DocumentId, ContentHead> = {};
        for (const [id, doc] of Object.entries(database.documents)) {
            if (doc.remote) {
                heads[id] = doc.remote;
            }
        }

        // Fold every page before touching local files. If fetching is interrupted,
        // discard this work and retry from the last committed cursor.
        for (;;) {
            const after = cursor;
            for (const event of batch.events) {
                if (event.eventId <= cursor) {
                    continue;
                }

                if (event.eventId !== cursor + 1) {
                    throw new PermanentSyncError(
                        "Non-contiguous event history; refusing to skip changes"
                    );
                }

                cursor = event.eventId;
                if (event.type === SyncEventType.FileManifest) {
                    if (
                        event.fileManifest.fileManifestId >
                        manifest.fileManifestId
                    ) {
                        manifest = event.fileManifest;
                    }
                } else {
                    const previous = heads[event.document.documentId];
                    if (
                        previous === undefined ||
                        previous.vaultUpdateId < event.document.vaultUpdateId
                    ) {
                        heads[event.document.documentId] = selectContentHead(
                            event.document
                        );
                    }
                }
            }

            const end = batch.endEventId;
            if (
                end !== cursor ||
                end > batch.headEventId ||
                (end === after && end < batch.headEventId)
            ) {
                throw new PermanentSyncError("Incomplete event batch");
            }

            if (end === batch.headEventId) {
                break;
            }

            batch = await this.service.getEvents(cursor);
        }

        // Three-way merging compares snapshots. Replaying intermediate remote
        // edits can discard a local edit even when the remote ends at its base.
        return { manifest, cursor, heads };
    }
}

export interface RemoteApplicationOptions {
    cursor?: VaultUpdateId;
    initial?: VaultSnapshot;
    clearPending?: boolean;
    heads?: Record<DocumentId, ContentHead>;
}
