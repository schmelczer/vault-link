import { documentEntries, parseDocumentId, type DocumentId } from "../domain";
import { SyncError } from "../errors/errors";
import type { SyncJournal } from "../persistence/journal";
import {
    observedFile,
    requireCheckpoint,
    sharedContentHash,
    type Checkpoint,
    type RemoteDocMeta,
    type SyncSnapshot
} from "../persistence/state";
import type { VaultSnapshot } from "../services/http-response";
import type { SyncService } from "../services/sync-service";
import { validatePortablePaths } from "../utils/portable-path";

export interface RemoteSnapshot extends Checkpoint {
    source: "cache" | "server" | "restore";
    remoteDocs: SyncSnapshot["remoteDocs"];
}

export async function readSnapshot(
    service: SyncService,
    current: SyncSnapshot
): Promise<RemoteSnapshot> {
    const { headEventId, stateTag, pendingStateTag, inFlight } = current;
    const canReuse = headEventId !== undefined && !pendingStateTag && !inFlight;
    const snapshot = await service.getVaultSnapshot(
        canReuse ? stateTag : undefined,
        pendingStateTag ?? stateTag
    );

    if (!snapshot) {
        return {
            ...requireCheckpoint(current),
            source: "cache",
            remoteDocs: current.remoteDocs
        };
    }

    return {
        headEventId: snapshot.headEventId,
        stateTag: snapshot.stateTag,
        source: snapshot.historyReset === true ? "restore" : "server",
        remoteDocs: indexSnapshot(snapshot)
    };
}

export function indexSnapshot(
    snapshot: VaultSnapshot
): SyncSnapshot["remoteDocs"] {
    const remoteDocs: Record<DocumentId, RemoteDocMeta> = {};

    for (const doc of snapshot.documents) {
        const id = doc.documentId;
        if (Object.hasOwn(remoteDocs, id)) {
            throw SyncError.protocol(
                "Duplicate document ID in the server snapshot.",
                "automatic"
            );
        }

        remoteDocs[id] = remoteDocMeta(doc);
    }

    validatePortablePaths(Object.values(remoteDocs).map((doc) => doc.path));

    return remoteDocs;
}

export function remoteDocMeta({
    path,
    version,
    contentVersion,
    contentSize,
    contentHash,
    userId
}: RemoteDocMeta): RemoteDocMeta {
    return { path, version, contentVersion, contentSize, userId, contentHash };
}

// Match files and verify interrupted writes against the old identities first.
// Only server versions and receipts belong to the discarded history.
export function resetHistory(
    journal: SyncJournal,
    remoteDocs: SyncSnapshot["remoteDocs"]
): void {
    const previous = journal.state;
    journal.reset();

    for (const [id, doc] of documentEntries(previous.docs)) {
        if (doc.path === undefined) {
            continue;
        }

        const file =
            doc.observedHash === undefined
                ? { path: doc.path }
                : observedFile(doc.path, doc.observedHash, doc);

        if (!remoteDocs[id]) {
            // A different document may now own this name. Keep surviving
            // local files separate and never reuse a deleted server ID.
            if (doc.observedHash !== undefined) {
                journal.setDoc(parseDocumentId(crypto.randomUUID()), file);
            }

            continue;
        }

        const digest = sharedContentHash(doc);
        const pending = previous.inFlight?.[id];

        // A blocked file may still be awaiting its first scan after a crash.
        const writeHash =
            pending?.kind === "write" &&
            pending.resultHash === pending.base.hash
                ? pending.resultHash
                : doc.discardedWriteHash;

        // The last shared name distinguishes an offline rename from a remote
        // move. A first download may only have reserved its destination.
        const basePath =
            doc.basePath ??
            (doc.observedHash === undefined ? doc.path : undefined);

        journal.setDoc(id, {
            ...file,
            ...(basePath !== undefined && { basePath }),
            ...(digest !== undefined && { discardedBranchHash: digest }),
            ...(writeHash !== undefined && { discardedWriteHash: writeHash })
        });
    }
}
