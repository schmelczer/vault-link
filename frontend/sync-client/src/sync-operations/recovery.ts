import { documentEntries } from "../domain";
import type { SyncJournal } from "../persistence/journal";
import type { SyncService } from "../services/sync-service";
import type { Manifest } from "./manifest";

// Resolve each interrupted PUT before using the shared version. Once the
// server cancels a request, even a delayed copy of it cannot commit.
export async function recoverUploads(
    journal: SyncJournal,
    { blockedIds, stateTag, remoteDocs }: Manifest,
    service: SyncService
): Promise<"ready" | "rescan"> {
    for (const [id, receipt] of documentEntries(journal.state.inFlight ?? {})) {
        if (receipt.kind !== "upload" || blockedIds.has(id)) {
            continue;
        }

        const { requestId, parentVersionId, path, hash } = receipt;
        const status = await service.resolveUpload(id, requestId, stateTag);

        if (!status) {
            return "rescan";
        }

        journal.setOperation(id, undefined);
        const doc = journal.state.docs[id];
        if (!doc) {
            continue;
        }

        const { version, hasHistory } = status;

        // A deleted ID cannot be reused, even when a competing create
        // claimed and deleted it before our request arrived.
        const deleted =
            version === null
                ? parentVersionId === null && hasHistory && !remoteDocs[id]
                : path === null;

        if (deleted && doc.kind === "present") {
            journal.fork(id);
        } else if (version !== null && path !== null) {
            journal.setDoc(id, {
                ...doc,
                basePath: path,
                baseVersion: version,
                ...(hash !== undefined && { baseContent: { version, hash } })
            });
        }

        journal.setPendingStateTag(stateTag);
    }

    return "ready";
}
