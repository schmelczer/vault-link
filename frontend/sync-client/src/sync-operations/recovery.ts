import type { SyncJournal } from "../persistence/journal";
import type { DocState, InFlightDoc } from "../persistence/state";
import type { SyncService } from "../services/sync-service";
import type { Manifest } from "./manifest";

// Recover the merge base before deciding whether a remote deletion wins
// or a local edit needs a new identity.
export async function recoverUploads(
    journal: SyncJournal,
    { remoteDocs, stateTag, excluded }: Manifest,
    service: Pick<SyncService, "getUploadStatus">
): Promise<void> {
    const { state } = journal;
    const ids = new Set(Object.keys(state.inFlight ?? {}));

    for (const [id, doc] of Object.entries(state.docs)) {
        if (doc.unconfirmed) {
            ids.add(id);
        }
    }

    for (const id of ids) {
        if (excluded.has(id)) {
            continue;
        }

        const operation = state.inFlight?.[id];
        const active = operation?.kind === "upload" ? operation : undefined;
        const doc = state.docs[id];
        const earlier = doc?.unconfirmed ?? [];
        const latest = active ?? earlier.at(-1);
        if (!latest) {
            continue;
        }

        const remote = remoteDocs[id];
        let parentCurrent = remote?.version === latest.parentVersion;
        const next: DocState = { ...doc };
        delete next.unconfirmed;

        // Only one of the requests against this parent can have committed.
        // A conflict on the newest request says nothing about the earlier ones.
        if (doc && !parentCurrent) {
            const receipts: readonly InFlightDoc[] = active
                ? [...earlier, active]
                : earlier;

            for (const receipt of receipts) {
                if (receipt.path === null || receipt.hash === undefined) {
                    continue;
                }

                const { version, hasHistory } = await service.getUploadStatus(
                    id,
                    receipt.requestId,
                    stateTag
                );

                if (version !== null) {
                    next.basePath = receipt.path;
                    next.baseVersion = version;
                    next.baseContent = { version, hash: receipt.hash };
                    break;
                }

                if (!remote && receipt.parentVersion === null) {
                    if (!hasHistory) {
                        parentCurrent = true;
                        break;
                    }

                    // Another create used this now-deleted ID.
                    next.basePath = receipt.path;
                }
            }

            if (
                remote &&
                receipts.some(
                    (receipt) =>
                        receipt.hash === undefined &&
                        receipt.path === remote.path
                )
            ) {
                // A late rename may be an intermediate stop on the way to
                // the current local name, including moves that break a cycle.
                next.basePath = remote.path;
                if (next.baseContent?.version === remote.contentVersion) {
                    next.baseVersion = remote.version;
                }
            }
        }

        if (parentCurrent) {
            // Keep an identical retry in flight. A superseded request must
            // follow the document even when a revert leaves nothing to send.
            if (
                doc &&
                active &&
                active.path !== null &&
                (active.path !== doc.path ||
                    (active.hash ?? doc.baseContent?.hash) !== doc.observedHash)
            ) {
                journal.setDoc(id, {
                    ...doc,
                    unconfirmed: [...earlier, active]
                });
                journal.setOperation(id, undefined);
            }

            continue;
        }

        if (doc) {
            journal.setDoc(id, next);
        }

        if (active) {
            journal.setOperation(id, undefined);
        }

        journal.setPendingStateTag(stateTag);
    }
}
