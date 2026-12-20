import type { FileStreams } from "../file-operations/streams";
import type {
    ContentBase,
    DocumentId,
    RemoteDocMeta,
    SyncState
} from "../persistence/store";
import type { SyncService } from "../services/sync-service";
import { hash } from "../utils/content-utils";

type HistoryReader = Pick<
    SyncService,
    "firstContentAfter" | "getDocumentVersionContent"
> &
    Partial<Pick<SyncService, "streamDocument">>;

// Establish which base the local bytes actually descend from *before* deciding
// whether a remote deletion wins or a local edit needs a new identity.
export async function recoverUploads(
    state: SyncState,
    remoteDocs: Readonly<Record<DocumentId, RemoteDocMeta>>,
    stateTag: string,
    service: HistoryReader,
    excluded: ReadonlyMap<DocumentId, unknown>,
    streams?: FileStreams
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

        if (doc && receipt.path !== null && receipt.hash !== undefined) {
            const candidate = await firstWrite(
                service,
                id,
                parent,
                remote,
                stateTag,
                streams
            );

            const missingCreate = !remote && receipt.parentVersion === null;
            if (!candidate && missingCreate) {
                // The create never reached the server. Keep its request ID.
                continue;
            }

            if (candidate?.hash === receipt.hash) {
                doc.basePath = receipt.path;
                doc.baseVersion = candidate.version;
                doc.baseContent = candidate;
            } else if (missingCreate) {
                // Another create used this now-deleted ID. Preserve our bytes
                // under a fresh ID when handling remote deletions.
                doc.basePath = receipt.path;
            }
        } else if (doc && remote && remote.path === receipt.path) {
            // Includes temporary renames used to break cycles.
            doc.basePath = remote.path;

            if (doc.baseContent?.version === remote.contentVersion) {
                doc.baseVersion = remote.version;
            }
        }

        delete state.inFlight?.[id];
        state.pendingStateTag = stateTag;
    }
}

async function firstWrite(
    service: HistoryReader,
    documentId: DocumentId,
    parent: number,
    remote: RemoteDocMeta | undefined,
    stateTag: string,
    streams?: FileStreams
): Promise<ContentBase | undefined> {
    // A rename leaves the content version unchanged. An adjacent content
    // version is necessarily the first change after the parent.
    if (remote && remote.contentVersion <= parent) {
        return undefined;
    }

    const version =
        remote?.contentVersion === parent + 1
            ? remote.contentVersion
            : await service.firstContentAfter(documentId, parent, stateTag);

    if (version === null) {
        return undefined;
    }

    if (streams && service.streamDocument) {
        const download = service.streamDocument.bind(service);

        return {
            version,
            hash: await streams.digest(async (consume) =>
                download(
                    { documentId, vaultUpdateId: version, stateTag },
                    consume
                )
            )
        };
    }

    const bytes = await service.getDocumentVersionContent({
        documentId,
        vaultUpdateId: version,
        stateTag
    });

    return { version, hash: await hash(bytes) };
}
