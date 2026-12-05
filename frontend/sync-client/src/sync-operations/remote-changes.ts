import { SyncEventType } from "../services/protocol-types";
import type { VaultSnapshot } from "../services/types/VaultSnapshot";
import type {
    DocumentId,
    ContentHead,
    VaultUpdateId
} from "../persistence/database";
import type { SyncService } from "../services/sync-service";
import type { EventBatch } from "../services/types/EventBatch";
import type { FileManifest } from "../services/types/FileManifest";
import { PermanentSyncError } from "../errors/errors";

export interface RemoteChanges {
    manifest: FileManifest;
    cursor: VaultUpdateId;
    heads: Record<DocumentId, ContentHead>;
}

/** Validate one page and fold its final remote state without changing either input. */
export function foldRemoteEventBatch(
    previous: RemoteChanges,
    batch: EventBatch
): RemoteChanges {
    const next = structuredClone(previous);
    for (const event of batch.events) {
        // Repeated events and overlapping pages do not reapply older state.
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
            if (
                event.fileManifest.fileManifestId > next.manifest.fileManifestId
            ) {
                next.manifest = structuredClone(event.fileManifest);
            }
        } else {
            const { documentId, vaultUpdateId, contentSize } = event.document;
            const current = next.heads[documentId];
            if (
                current === undefined ||
                current.vaultUpdateId < vaultUpdateId
            ) {
                // Persist only version metadata, never transport content or cursors.
                next.heads[documentId] = { vaultUpdateId, contentSize };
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

// Fetch all pages before exposing the final state to local reconciliation.
export class RemoteHistoryReader {
    public constructor(
        private readonly service: Pick<SyncService, "getEvents">
    ) {}

    /** A failed fetch leaves the supplied incorporated snapshot unchanged. */
    public async read(
        initial: RemoteChanges,
        firstBatch?: EventBatch
    ): Promise<RemoteChanges> {
        let remote = initial;
        let batch = firstBatch ?? (await this.service.getEvents(remote.cursor));
        for (;;) {
            remote = foldRemoteEventBatch(remote, batch);
            if (remote.cursor === batch.headEventId) {
                return remote;
            }

            batch = await this.service.getEvents(remote.cursor);
        }
    }
}

export interface RemoteApplicationOptions {
    cursor?: VaultUpdateId;
    initial?: VaultSnapshot;
    clearPending?: boolean;
    heads?: Record<DocumentId, ContentHead>;
}
