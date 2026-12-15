import type {
    DocumentId,
    RemoteDocMeta,
    SyncState
} from "../persistence/store";
import type { SyncService } from "../services/sync-service";
import type { VaultSnapshot } from "../services/types/VaultSnapshot";
import { PermanentSyncError } from "../errors/errors";
import { hash } from "../utils/content-utils";

type HistoryReader = Pick<
    SyncService,
    "getDocumentHistory" | "getDocumentVersionContent"
>;

// Establish which base the local bytes actually descend from *before* deciding
// whether a remote deletion wins or a local edit needs a new identity.
export async function recoverUploads(
    state: SyncState,
    remoteDocs: Readonly<Record<DocumentId, RemoteDocMeta>>,
    snapshot: VaultSnapshot,
    service: HistoryReader,
    excluded: ReadonlyMap<DocumentId, unknown>
): Promise<void> {
    for (const [id, receipt] of Object.entries(state.inFlight ?? {})) {
        if (excluded.has(id) || receipt.kind !== "upload") {
            continue;
        }

        const remote = remoteDocs[id];
        const parent = receipt.parentVersion ?? 0;
        if (remote?.version === parent) {
            continue;
        }

        const doc = state.docs[id];
        if (doc && receipt.path !== null) {
            if (receipt.hash === undefined) {
                // Includes a temporary server rename. The desired path is
                // still on disk, and the temporary path is now the CAS base.
                if (remote?.path === receipt.path) {
                    doc.basePath = remote.path;
                    if (doc.baseContent?.version === remote.contentVersion) {
                        doc.baseVersion = remote.version;
                    }
                }
            } else {
                const version = await firstContentAfter(
                    service,
                    id,
                    parent,
                    remote?.contentVersion,
                    snapshot.headEventId
                );
                if (
                    version === undefined &&
                    !remote &&
                    receipt.parentVersion === null
                ) {
                    // The create never reached the server. Keep its request ID.
                    continue;
                }

                if (version !== undefined) {
                    const bytes = await service.getDocumentVersionContent({
                        documentId: id,
                        vaultUpdateId: version,
                        stateTag: snapshot.stateTag
                    });
                    const digest = await hash(bytes);
                    if (digest === receipt.hash) {
                        doc.basePath = receipt.path;
                        doc.baseVersion = version;
                        doc.baseContent = { version, hash: digest };
                    } else if (!remote && receipt.parentVersion === null) {
                        // History proves this UUID is tombstoned. Keep the
                        // unmatched local bytes under a fresh ID.
                        doc.basePath = receipt.path;
                    }
                }
            }
        }

        delete state.inFlight?.[id];
        state.pendingStateTag = snapshot.stateTag;
    }
}

// CAS means only the first content event after the parent could be ours.
// History is newest first and survives deletion. Bound it to this snapshot.
async function firstContentAfter(
    service: HistoryReader,
    id: DocumentId,
    parent: number,
    latest: number | undefined,
    head: number
): Promise<number | undefined> {
    if (latest !== undefined && latest <= parent) {
        return undefined;
    }

    let candidate = latest;
    let before = latest ?? head + 1;
    const pageSize = 64;
    while (before > parent + 1) {
        const page = await service
            .getDocumentHistory(id, pageSize, before)
            .catch((error: unknown) => {
                if (
                    error instanceof PermanentSyncError &&
                    error.message.startsWith("HTTP 404:") &&
                    latest === undefined
                ) {
                    return [];
                }

                throw error;
            });
        for (const { vaultUpdateId } of page) {
            if (vaultUpdateId <= parent) {
                return candidate;
            }

            if (vaultUpdateId >= before) {
                throw new Error("Document history is out of order");
            }

            candidate = before = vaultUpdateId;
        }

        if (page.length < pageSize) {
            break;
        }
    }

    return candidate;
}
