import assert from "node:assert/strict";
import type { StoredClient } from "sync-client/persistence";
import type { SyncClient, DocumentId } from "sync-client";
import { checkpointEntry } from "./checkpoint.ts";
import { digest } from "./oracle.ts";

export class CheckpointAudit {
    private readonly occurrences = new Map<string, number>();
    private latest: StoredClient["sync"];
    private head: string | undefined;

    saved({ sync }: StoredClient) {
        this.latest = sync;
        if (!sync) {
            return;
        }

        if (this.head !== sync.stateTag) {
            this.head = sync.stateTag;
            this.occurrences.clear();
        }

        // Detect cycles even when a retry assigns different request IDs.
        // A new completed snapshot starts a fresh budget.
        const key = digest(
            Buffer.from(
                JSON.stringify(sync, (key, value: unknown) =>
                    key === "requestId" ? undefined : value
                )
            )
        );
        const visits = (this.occurrences.get(key) ?? 0) + 1;

        assert(visits <= 12, "repeated checkpoint without progress");
        this.occurrences.set(key, visits);

        const destinations = new Set<string>();

        for (const op of Object.values(sync.inFlight ?? {})) {
            if (op.kind !== "move") {
                continue;
            }

            assert(
                op.path !== op.from &&
                    !destinations.has(op.path) &&
                    op.requestId &&
                    op.expectedHash,
                "inconsistent pending move"
            );
            destinations.add(op.path);
        }
    }

    statuses(client: Pick<SyncClient, "getDocumentSyncingStatus">) {
        const sync = this.latest;
        if (!sync) {
            return;
        }

        for (const [id, doc] of Object.entries(sync.docs)) {
            if (
                !doc.path ||
                client.getDocumentSyncingStatus(doc.path) !== "UP_TO_DATE"
            ) {
                continue;
            }

            const remote: (typeof sync.remoteDocs)[DocumentId] | undefined =
                checkpointEntry(sync.remoteDocs, id);
            assert(
                remote &&
                    remote.path === doc.path &&
                    remote.version === doc.baseVersion &&
                    remote.contentVersion === doc.baseContent?.version &&
                    remote.contentHash === doc.observedHash &&
                    remote.contentHash === doc.baseContent?.hash &&
                    !doc.unconfirmed?.length &&
                    !checkpointEntry(sync.inFlight, id) &&
                    !sync.pendingStateTag,
                "premature success for " + doc.path
            );
        }
    }
}
