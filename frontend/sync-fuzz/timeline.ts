import assert from "node:assert/strict";
import type { DeletedDocument } from "../sync-client/src/services/types/DeletedDocument.ts";
import type { HistoryVersion } from "../sync-client/src/services/types/HistoryVersion.ts";
import type { TrashPage } from "../sync-client/src/services/types/TrashPage.ts";
import type { Sandbox } from "./server.ts";
import { checkReads } from "./reads.ts";
import { checkNames } from "./namespace.ts";
import { Namespace } from "./oracle.ts";
import { eventId, type Attempt, type Ledger } from "./types.ts";

// These test vaults start empty and retain deleted documents for the entire
// run. A document's last version is visible either in the snapshot or in trash.
// Walk backwards along the actual request parents, then replay all path changes
// forwards, including the ones whose replies never made it out of the worker.
export async function checkTimeline(
    server: Pick<Sandbox, "get">,
    ledger: Ledger,
    content: Map<number, HistoryVersion>,
    commits: Map<string, number>
) {
    const { snapshot, attempts, acks } = ledger;
    assert(snapshot);

    const deleted = await readTrash(server, snapshot.headEventId);
    const events = new Map<number, Attempt>();

    for (const [id, sends] of attempts ?? []) {
        const first = sends[0]!;
        const ack = acks.get(id);
        const version = ack ? eventId(ack) : commits.get(id);

        if (version !== undefined) {
            assert(!events.has(version), "duplicate event " + version);
            events.set(version, first);
        }
    }

    const visited = new Set<number>();

    function walk(
        documentId: string,
        tip: number,
        path: string | null,
        contentVersion: number,
        size: number
    ) {
        let cursor: number | null = tip;
        let expectedPath: string | null | undefined = path;
        let latest = true;

        while (cursor !== null) {
            const version: number = cursor;
            const label = "event " + version + " for " + documentId;
            assert(!visited.has(version), "reused " + label);
            visited.add(version);

            const deletion = deleted.get(version);
            const event = events.get(version);

            assert(
                event?.documentId === documentId,
                "no matching request for " + label
            );
            const { request } = event;
            const row = content.get(version);

            if (expectedPath !== undefined) {
                assert.equal(
                    request.path,
                    expectedPath,
                    "wrong path at " + label
                );
            }

            if (deletion) {
                assert.equal(request.path, null, label);
                assert.equal(deletion.documentId, documentId, label);
                assert.equal(deletion.userId, "test", label);
                assert(
                    deletion.stateTag.startsWith(version + ":"),
                    "wrong deletion checkpoint at " + label
                );
                assert(
                    Number.isFinite(Date.parse(deletion.deletedDate)),
                    label
                );
                assert(
                    attempts
                        ?.get(request.requestId)
                        ?.some(
                            (send) =>
                                send.request.deviceId === deletion.deviceId
                        ),
                    "wrong deletion device at " + label
                );

                const receipt = acks.get(request.requestId);
                if (receipt) {
                    assert.equal(
                        deletion.stateTag,
                        receipt.ack.stateTag,
                        label
                    );
                }
            } else {
                assert(
                    request.path !== null,
                    "missing deletion in trash at " + label
                );
            }

            if (row && latest) {
                assert.equal(
                    version,
                    contentVersion,
                    "stale content at " + label
                );
                assert.equal(row.contentSize, size, label);
                latest = false;
            }

            const parent = request.parentVersionId;
            assert(
                parent === null ? row : parent > 0 && parent < version,
                "invalid parent at " + label
            );
            expectedPath = deletion?.path;
            cursor = parent;
        }

        assert(!latest, "missing content for " + documentId);
    }

    for (const doc of snapshot.documents) {
        walk(
            doc.documentId,
            doc.version,
            doc.path,
            doc.contentVersion,
            doc.contentSize
        );
    }

    for (const doc of deleted.values()) {
        walk(
            doc.documentId,
            doc.deletedVersion,
            null,
            doc.contentVersion,
            doc.contentSize
        );
    }

    assert.equal(
        visited.size,
        snapshot.headEventId,
        "unexplained events in vault history"
    );

    const namespace = new Namespace();

    for (let version = 1; version <= snapshot.headEventId; version++) {
        const event = events.get(version);
        assert(event && visited.has(version), "missing event " + version);

        if (event.request.path === null) {
            namespace.remove(event.documentId);
        } else {
            namespace.put(event.documentId, event.request.path);
        }
    }

    checkNames(events, ledger);
    checkReads(events, ledger, content, deleted);
    return events;
}

async function readTrash(server: Pick<Sandbox, "get">, head: number) {
    const deleted = new Map<number, DeletedDocument>();
    const size = 8;
    let before = head + 1;
    let total: number | undefined;
    let bytes = 0;

    for (;;) {
        const page: TrashPage = await (
            await server.get(`/trash?before=${before}&page_size=${size}`)
        ).json();

        total ??= page.totalCount;
        assert.equal(page.totalCount, total, "trash count changed");
        assert.equal(
            page.documents.length,
            Math.min(size, total - deleted.size),
            "truncated trash page"
        );

        for (const row of page.documents) {
            const version = row.deletedVersion;
            assert(
                Number.isSafeInteger(version) &&
                    version > 0 &&
                    version < before,
                "unordered trash"
            );
            deleted.set(version, row);
            bytes += row.contentSize;
            before = version;
        }

        if (deleted.size === total) {
            assert.equal(
                page.nextBefore,
                null,
                "unexpected trash continuation"
            );
            assert.equal(page.totalBytes, bytes, "incorrect trash byte count");
            return deleted;
        }

        assert.equal(page.nextBefore, before, "wrong trash continuation");
    }
}
