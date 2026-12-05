import { SyncEventType, UpdateResponseType } from "../services/protocol-types";
import type {
    ContentHead,
    DocumentId,
    DocumentState,
    PendingRequest,
    RelativePath,
    StoredDatabase
} from "../persistence/database";
import type { FileManifest } from "../services/types/FileManifest";
import type { DocumentUpdateResponse } from "../services/types/DocumentUpdateResponse";
import type { FileManifestUpdateResponse } from "../services/types/FileManifestUpdateResponse";

export interface ContentUploadCandidate {
    documentId: DocumentId;
    path: RelativePath;
    base: DocumentState["base"];
}

export type UploadReply =
    | {
          type: SyncEventType.Content;
          pending: Extract<PendingRequest, { type: SyncEventType.Content }>;
          response: DocumentUpdateResponse;
      }
    | {
          type: SyncEventType.FileManifest;
          pending: Extract<
              PendingRequest,
              { type: SyncEventType.FileManifest }
          >;
          response: FileManifestUpdateResponse;
      };

export type UploadTransition =
    | { type: "accepted"; state: StoredDatabase }
    | {
          type: "stale";
          manifest: FileManifest;
          options: {
              clearPending: true;
              heads?: Record<DocumentId, ContentHead>;
          };
      };

/** Select materialized, eligible documents without reading disk or choosing payloads. */
export function selectContentUploadCandidates(
    state: Pick<
        StoredDatabase,
        "actualFileManifest" | "documents" | "excluded"
    >,
    blockedPaths: ReadonlySet<RelativePath>,
    oversizedRemoteIds: ReadonlySet<DocumentId>
): ContentUploadCandidate[] {
    const candidates: ContentUploadCandidate[] = [];
    for (const [documentId, path] of Object.entries(state.actualFileManifest)) {
        const document = state.documents[documentId];
        if (
            state.excluded?.[documentId] !== undefined ||
            document?.observedHash === undefined ||
            blockedPaths.has(path) ||
            oversizedRemoteIds.has(documentId)
        ) {
            continue;
        }

        candidates.push({ documentId, path, base: document.base });
    }

    return candidates;
}

/** Accepted bases describe the exact sent snapshot, preserving any newer local work. */
export function applyUploadReply(
    state: Readonly<StoredDatabase>,
    reply: UploadReply
): UploadTransition {
    if (reply.type === SyncEventType.FileManifest) {
        if (reply.response.type === UpdateResponseType.StaleBase) {
            return {
                type: "stale",
                manifest: {
                    fileManifestId: reply.response.fileManifestId,
                    entries: structuredClone(reply.response.entries)
                },
                options: { clearPending: true }
            };
        }

        const next: StoredDatabase = structuredClone(state);
        next.parentFileManifest = {
            fileManifestId: reply.response.fileManifestId,
            entries: structuredClone(reply.pending.request.entries)
        };
        delete next.pending;
        return { type: "accepted", state: next };
    }

    const { pending, response } = reply;
    if (response.type === UpdateResponseType.StaleBase) {
        return {
            type: "stale",
            manifest: structuredClone(state.parentFileManifest),
            options: {
                clearPending: true,
                heads: {
                    [pending.documentId]: {
                        vaultUpdateId: response.vaultUpdateId,
                        contentSize: response.contentSize
                    }
                }
            }
        };
    }

    const next: StoredDatabase = structuredClone(state);
    const document = (next.documents[pending.documentId] ??= {});
    document.base = {
        vaultUpdateId: response.vaultUpdateId,
        hash: pending.hash
    };
    delete document.remote;
    delete next.pending;
    return { type: "accepted", state: next };
}
