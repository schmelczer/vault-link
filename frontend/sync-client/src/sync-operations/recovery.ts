import { type DocumentId, documentKeys, documentEntries } from "../domain";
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
    const ids = new Set(documentKeys(state.inFlight ?? {}));

    for (const [id, doc] of documentEntries(state.docs)) {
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
        let absent: InFlightDoc | undefined = undefined;
        let parentCurrent = remote?.version === latest.parentVersion;
        const next: DocState = { ...doc };
        delete next.unconfirmed;

        // Only one of the requests against this parent can have committed.
        // A conflict on the newest request says nothing about the earlier ones.
        if (doc && !parentCurrent) {
            const receipts: readonly InFlightDoc[] = active
                ? [...earlier, active]
                : earlier;

            const evidence = await resolveReceipts(
                id,
                receipts,
                next,
                remote !== undefined,
                stateTag,
                service
            );

            if (evidence === "fork") {
                journal.fork(id);
                continue;
            }

            parentCurrent = evidence.current;
            ({ absent } = evidence);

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
            if (doc) {
                retainRetry(journal, id, doc, active, absent, stateTag);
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

// Resolve the first committed request in submission order. An absent create
// can be retried against its original parent until the server state changes.
async function resolveReceipts(
    id: DocumentId,
    receipts: readonly InFlightDoc[],
    next: DocState,
    exists: boolean,
    stateTag: Manifest["stateTag"],
    service: Pick<SyncService, "getUploadStatus">
): Promise<"fork" | { current: boolean; absent?: InFlightDoc }> {
    for (const receipt of receipts) {
        if (receipt.hash === undefined || receipt.path === null) {
            if (
                !exists &&
                receipt.parentVersion !== null &&
                (receipt.path !== null || next.observedHash !== undefined)
            ) {
                const { version } = await service.getUploadStatus(
                    id,
                    receipt.requestId,
                    stateTag,
                    {
                        path: receipt.path,
                        parent: receipt.parentVersion
                    }
                );

                if (version !== null) {
                    // Preserve a deliberate undo only if our timed-out
                    // deletion won. A later peer deletion still applies.
                    if (receipt.path === null) {
                        return "fork";
                    }

                    next.basePath = receipt.path;
                    next.baseVersion = version;
                    break;
                }
            }

            continue;
        }

        if (
            !exists &&
            receipt.parentVersion === null &&
            receipt.noHistoryAt === stateTag
        ) {
            return { current: true };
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

        if (!exists && receipt.parentVersion === null) {
            if (!hasHistory) {
                return { current: true, absent: receipt };
            }

            // Another create used this now-deleted ID.
            next.basePath = receipt.path;
        }
    }

    return { current: false };
}

function retainRetry(
    journal: SyncJournal,
    id: DocumentId,
    doc: DocState,
    active: InFlightDoc | undefined,
    absent: InFlightDoc | undefined,
    stateTag: Manifest["stateTag"]
): void {
    const earlier = doc.unconfirmed ?? [];

    // Keep an identical retry in flight. A superseded request must
    // follow the document even when a revert leaves nothing to send.
    if (absent && !active) {
        journal.setDoc(id, {
            ...doc,
            unconfirmed: earlier.map((receipt) =>
                receipt === absent
                    ? { ...receipt, noHistoryAt: stateTag }
                    : receipt
            )
        });
    }

    if (
        active &&
        (active.path === null
            ? doc.observedHash !== undefined
            : active.path !== doc.path ||
              (active.hash ?? doc.baseContent?.hash) !== doc.observedHash)
    ) {
        journal.setDoc(id, {
            ...doc,
            unconfirmed: [
                ...earlier,
                active === absent
                    ? { ...active, noHistoryAt: stateTag }
                    : active
            ]
        });
        journal.setOperation(id, undefined);
    }
}
