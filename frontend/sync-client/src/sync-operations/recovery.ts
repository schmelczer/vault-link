import {
    type DocumentId,
    type StateTag,
    documentKeys,
    documentEntries
} from "../domain";
import type { SyncJournal } from "../persistence/journal";
import type { DocState, InFlightDoc } from "../persistence/state";
import type { SyncService } from "../services/sync-service";
import type { Manifest } from "./manifest";

type StatusService = Pick<SyncService, "getUploadStatus">;

type Resolution =
    | { kind: "retry"; absent?: InFlightDoc }
    | { kind: "settled"; doc: DocState }
    | { kind: "fork" };

// Resolve interrupted uploads before comparing the local and remote edits.
export async function recoverUploads(
    journal: SyncJournal,
    manifest: Manifest,
    service: StatusService
): Promise<void> {
    const { docs, inFlight } = journal.state;
    const ids = new Set(documentKeys(inFlight ?? {}));

    for (const [id, doc] of documentEntries(docs)) {
        if (doc.unconfirmed) {
            ids.add(id);
        }
    }

    for (const id of ids) {
        if (manifest.blockedIds.has(id)) {
            continue;
        }

        const operation = inFlight?.[id];
        const active = operation?.kind === "upload" ? operation : undefined;
        const doc: DocState = docs[id] ?? {};
        const earlier = doc.unconfirmed ?? [];
        const receipts = active ? [...earlier, active] : earlier;

        if (!receipts.length) {
            continue;
        }

        const result = await resolveReceipts(
            id,
            receipts,
            doc,
            manifest,
            service
        );

        switch (result.kind) {
            case "fork":
                journal.fork(id);
                break;
            case "retry":
                retainRetry(
                    journal,
                    id,
                    doc,
                    active,
                    manifest.stateTag,
                    result.absent
                );
                break;
            case "settled":
                journal.setDoc(id, result.doc);
                journal.setOperation(id, undefined);
                journal.setPendingStateTag(manifest.stateTag);
                break;
        }
    }
}

// At most one request against this parent can have committed. Check earlier
// attempts too, even if the most recent request returned a conflict.
async function resolveReceipts(
    id: DocumentId,
    receipts: readonly InFlightDoc[],
    doc: DocState,
    { remoteDocs, stateTag }: Manifest,
    service: StatusService
): Promise<Resolution> {
    const remote = remoteDocs[id];
    if (remote && remote.version === receipts.at(-1)?.parentVersion) {
        return { kind: "retry" };
    }

    const exists = remote !== undefined;
    const { unconfirmed: _unconfirmed, ...next } = doc;

    for (const receipt of receipts) {
        const { path, hash, parentVersion, requestId } = receipt;

        // A delete receipt only matters when the user restored the file.
        if (path === null && (exists || doc.observedHash === undefined)) {
            continue;
        }

        const missingCreate =
            !exists && parentVersion === null && path !== null;
        if (missingCreate && receipt.noHistoryAt === stateTag) {
            return { kind: "retry" };
        }

        const metadata =
            hash === undefined && parentVersion !== null
                ? { path, parent: parentVersion }
                : undefined;
        const { version, hasHistory } = await service.getUploadStatus(
            id,
            requestId,
            stateTag,
            metadata
        );

        if (version !== null) {
            if (path === null) {
                return { kind: "fork" };
            }

            next.basePath = path;
            next.baseVersion = version;
            if (hash !== undefined) {
                next.baseContent = { version, hash };
            }

            break;
        }

        if (missingCreate) {
            if (!hasHistory) {
                return { kind: "retry", absent: receipt };
            }

            // Another create used this now-deleted ID.
            next.basePath = path;
        }
    }

    return { kind: "settled", doc: next };
}

// A matching request can be retried in place. A superseded request may
// still arrive after a local edit or revert, so retain it on the document.
function retainRetry(
    journal: SyncJournal,
    id: DocumentId,
    doc: DocState,
    active: InFlightDoc | undefined,
    stateTag: StateTag,
    absent?: InFlightDoc
): void {
    const earlier = doc.unconfirmed ?? [];

    if (!active && !absent) {
        return;
    }

    if (active) {
        const unchanged =
            active.path === null
                ? doc.observedHash === undefined
                : active.path === doc.path &&
                  (active.hash ?? doc.baseContent?.hash) === doc.observedHash;

        if (unchanged) {
            return;
        }

        journal.setOperation(id, undefined);
    }

    const unconfirmed = active ? [...earlier, active] : earlier;
    journal.setDoc(id, {
        ...doc,
        unconfirmed: unconfirmed.map((receipt) =>
            receipt === absent ? { ...receipt, noHistoryAt: stateTag } : receipt
        )
    });
}
