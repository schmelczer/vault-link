import type { DocumentId, RemoteDocMeta } from "../persistence/state";
import type { SyncChanges } from "../persistence/changes";
import type { SyncService } from "../services/sync-service";

// Recover the merge base before deciding whether a remote deletion wins
// or a local edit needs a new identity.
export async function recoverUploads(
    changes: SyncChanges,
    remoteDocs: Readonly<Record<DocumentId, RemoteDocMeta>>,
    stateTag: string,
    service: Pick<SyncService, "getUploadStatus">,
    excluded: ReadonlySet<DocumentId>
): Promise<void> {
    const { state } = changes;

    for (const [id, receipt] of Object.entries(state.inFlight ?? {})) {
        if (excluded.has(id) || receipt.kind !== "upload") {
            continue;
        }

        const remote = remoteDocs[id];

        if (remote?.version === receipt.parentVersion) {
            // The parent is still current. We can retry the same request.
            continue;
        }

        const prior = state.docs[id];
        const doc = prior && { ...prior };

        if (doc && receipt.path !== null && receipt.hash !== undefined) {
            const { version, hasHistory } = await service.getUploadStatus(
                id,
                receipt.requestId,
                stateTag
            );

            if (version !== null) {
                doc.basePath = receipt.path;
                doc.baseVersion = version;
                doc.baseContent = { version, hash: receipt.hash };
            } else if (!remote && receipt.parentVersion === null) {
                if (!hasHistory) {
                    // The create never reached the server. Keep its request ID.
                    continue;
                }

                // Another create used this now-deleted ID. Preserve our bytes
                // under a fresh ID when handling remote deletions.
                doc.basePath = receipt.path;
            }
        } else if (doc && remote?.path === receipt.path) {
            // Includes temporary renames used to break cycles.
            doc.basePath = remote.path;

            if (doc.baseContent?.version === remote.contentVersion) {
                doc.baseVersion = remote.version;
            }
        }

        changes.setDoc(id, doc);
        changes.setOperation(id, undefined);
        changes.pending(stateTag);
    }
}
