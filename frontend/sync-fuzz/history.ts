import assert from "node:assert/strict";
import { digest } from "./oracle.ts";
import { checkTimeline } from "./timeline.ts";
import type { HistoryVersion } from "../sync-client/src/services/types/HistoryVersion.ts";
import type { UploadStatus } from "../sync-client/src/services/types/UploadStatus.ts";
import type { Sandbox } from "./server.ts";
import { eventId, type Attempt, type Ledger } from "./types.ts";

export function recordAttempt(ledger: Ledger, attempt: Attempt) {
    const { request } = attempt;
    const attempts = (ledger.attempts ??= new Map());
    const previous = attempts.get(request.requestId) ?? [];
    const first = previous[0];

    if (first) {
        assert.deepEqual(
            attempt,
            {
                ...first,
                request: { ...first.request, deviceId: request.deviceId }
            },
            "request changed before its first receipt"
        );
    }

    previous.push(attempt);
    attempts.set(request.requestId, previous);
}

// Reconstruct content events even when a worker died between commit and reply.
// Resolve each dispatched request at the final checkpoint, then independently
// walk the public history, including deleted documents and superseded uploads.
export async function checkHistory(
    server: Pick<Sandbox, "get">,
    ledger: Ledger,
    probeReceipts = false
) {
    const { snapshot, attempts, acks } = ledger;
    assert(snapshot, "history needs a settled snapshot");

    const { headEventId, stateTag } = snapshot;
    const byId = new Map(
        snapshot.documents.map((doc) => [doc.documentId, doc])
    );
    const documents = new Set(byId.keys());
    const expected = new Map<number, Attempt[]>();
    const statusReads = [...(ledger.statusReads ?? [])];
    const committed = new Map<string, number>();
    const firstContent = new Map<string, number>();
    const versions = new Set<number>();
    const queries = new Map<string, URLSearchParams>();

    async function resolveAttempts() {
        for (const [id, sends] of attempts ?? []) {
            const first = sends[0];
            assert(first);

            const { documentId, request } = first;
            const query = new URLSearchParams({
                requestId: id,
                baseStateTag: stateTag
            });

            // The server records metadata-only requests separately from content.
            // Use the original parent and destination to resolve a lost reply.
            if (request.hash === undefined) {
                assert(
                    request.parentVersionId !== null,
                    "missing metadata parent"
                );
                query.set("parentVersionId", String(request.parentVersionId));

                if (request.path !== null) {
                    query.set("renamePath", request.path);
                }
            }

            if (probeReceipts) {
                queries.set(id, query);
            }

            const status: UploadStatus = await (
                await server.get(
                    `/documents/${documentId}/upload-status?${query}`
                )
            ).json();

            const receipt = acks.get(id);
            const version = status.version;

            if (receipt) {
                assert.equal(
                    version,
                    eventId(receipt),
                    "incorrect upload status for " + id
                );
            }

            if (status.hasHistory) {
                documents.add(documentId);
            }

            statusReads.push({
                documentId,
                requestId: id,
                through: headEventId,
                result: status
            });

            if (version === null) {
                continue;
            }

            assert(
                status.hasHistory &&
                    Number.isSafeInteger(version) &&
                    version > (request.parentVersionId ?? 0) &&
                    version <= headEventId,
                "invalid upload status for " + id
            );
            assert(
                !versions.has(version),
                "different requests claim version " + version
            );

            versions.add(version);
            committed.set(id, version);

            if (request.hash === undefined) {
                continue;
            }

            expected.set(version, sends);

            for (const conflict of ledger.conflicts ?? []) {
                if (
                    conflict.path === request.path &&
                    version > conflict.since &&
                    version <= conflict.through &&
                    conflict.candidates.has(request.hash)
                ) {
                    assert.equal(
                        request.hash,
                        conflict.winner,
                        "first accepted conflict version displaced at " +
                            request.path
                    );
                }
            }
        }
    }

    await resolveAttempts();
    checkRevisions(ledger, expected);

    const content = new Map<number, HistoryVersion>();
    const pageSize = 8;

    async function checkDocumentHistory(documentId: string) {
        let before = headEventId + 1;
        let newer: Attempt | undefined;
        const live = byId.get(documentId);

        for (;;) {
            const rows: HistoryVersion[] = await (
                await server.get(
                    `/documents/${documentId}/history?before=${before}&page_size=${pageSize}`
                )
            ).json();

            assert(
                Array.isArray(rows) && rows.length <= pageSize,
                "invalid history page"
            );

            for (const row of rows) {
                const version = row.vaultUpdateId;
                const sends = expected.get(version);
                const first = sends?.[0];
                const label = "history at version " + version;

                assert(
                    first && sends && version < before,
                    "unexpected or unordered " + label
                );
                assert.equal(row.documentId, documentId, label);
                assert.equal(first.documentId, documentId, label);
                assert.equal(row.userId, "test", label);
                assert.equal(row.contentHash, first.request.hash, label);
                assert(
                    row.stateTag.startsWith(version + ":"),
                    "wrong checkpoint in " + label
                );
                assert(
                    Number.isFinite(Date.parse(row.updatedDate)),
                    "invalid timestamp in " + label
                );

                if (newer) {
                    assert(
                        (newer.request.parentVersionId ?? 0) >= version,
                        "history skipped a parent at " + before
                    );
                    assert.notEqual(
                        newer.request.hash,
                        first.request.hash,
                        "redundant content revision at " + before
                    );
                } else if (live) {
                    assert.equal(
                        live.contentVersion,
                        version,
                        "snapshot does not name newest content"
                    );
                    assert.equal(live.userId, row.userId, label);
                    assert.equal(live.deviceId, row.deviceId, label);
                    assert.equal(live.updatedDate, row.updatedDate, label);
                }

                firstContent.set(documentId, version);
                newer = first;
                assert(
                    sends.some(
                        ({ request }) => request.deviceId === row.deviceId
                    ),
                    "wrong device in " + label
                );

                const receipt = acks.get(first.request.requestId)?.ack;

                if (receipt?.type === "Accepted") {
                    assert.equal(row.stateTag, receipt.stateTag, label);
                    assert.equal(
                        row.updatedDate,
                        receipt.document.updatedDate,
                        label
                    );
                    assert.equal(
                        row.deviceId,
                        receipt.document.deviceId,
                        label
                    );
                    assert.equal(
                        row.contentSize,
                        receipt.document.contentSize,
                        label
                    );
                } else {
                    // inspect() already verifies immutable bytes for captured receipts.
                    const response = await server.get(
                        `/documents/${documentId}/versions/${version}/content?baseStateTag=${encodeURIComponent(row.stateTag)}`
                    );
                    const data = Buffer.from(await response.arrayBuffer());

                    assert.equal(data.length, row.contentSize, label);
                    assert.equal(digest(data), first.request.hash, label);
                }

                content.set(version, row);
                expected.delete(version);
                before = version;
            }

            if (rows.length < pageSize) {
                assert(newer, "empty history for " + documentId);
                assert.equal(
                    newer.request.parentVersionId,
                    null,
                    "missing initial content"
                );
                break;
            }
        }
    }

    for (const documentId of documents) {
        await checkDocumentHistory(documentId);
    }

    assert.deepEqual(
        [...expected.keys()],
        [],
        "missing content history versions"
    );

    if (probeReceipts) {
        // A final positive lookup cannot distinguish a receipt that appeared
        // too early. Probe both sides of each known commit boundary, including
        // metadata-only events and requests whose response never arrived.
        const tags = new Map<number, string>([
            [0, "0:empty"],
            [headEventId, stateTag]
        ]);

        for (const [version, row] of content) {
            tags.set(version, row.stateTag);
        }

        for (const write of acks.values()) {
            tags.set(eventId(write), write.ack.stateTag);
        }

        for (const read of ledger.reads ?? []) {
            if ("seenHead" in read) {
                tags.set(read.seenHead, read.tag);
            }
        }

        for (const [requestId, version] of committed) {
            const { documentId, request } = attempts!.get(requestId)![0]!;
            const query = queries.get(requestId)!;
            const before = tags.get(version - 1) ?? request.baseStateTag;
            const at = tags.get(version);

            for (const tag of new Set([before, at])) {
                if (!tag || tag === stateTag) {
                    continue;
                }

                query.set("baseStateTag", tag);

                const result: UploadStatus = await (
                    await server.get(
                        `/documents/${documentId}/upload-status?${query}`
                    )
                ).json();

                statusReads.push({
                    documentId,
                    requestId,
                    through: Number(tag.split(":")[0]),
                    result
                });
            }
        }
    }

    for (const { documentId, requestId, through, result } of statusReads) {
        assert(
            Number.isSafeInteger(through) &&
                through >= 0 &&
                through <= headEventId,
            "invalid upload status checkpoint"
        );
        const version = committed.get(requestId);
        const attempt = attempts?.get(requestId)?.[0];
        const sameDocument = attempt?.documentId === documentId;

        assert.deepEqual(
            result,
            {
                version:
                    sameDocument && version !== undefined && version <= through
                        ? version
                        : null,
                hasHistory:
                    (firstContent.get(documentId) ?? Infinity) <= through
            },
            "incorrect upload status for " + requestId + " through " + through
        );
    }

    return checkTimeline(server, ledger, content, committed);
}

// Compare the whole commit sequence, independently of the merge library.
// Failed CAS attempts and repeated delivery of one receipt add no revisions.
function checkRevisions(ledger: Ledger, committed: Map<number, Attempt[]>) {
    if (!ledger.revisions?.length && !ledger.orderedSaves?.length) {
        return;
    }

    type Revision = {
        version: number;
        hash: string;
        actor: string | undefined;
    };
    const byPath = new Map<string, Revision[]>();

    for (const [version, sends] of [...committed].sort(([a], [b]) => a - b)) {
        const { path, hash } = sends[0]!.request;
        assert(path && hash);

        const revisions = byPath.get(path) ?? [];
        revisions.push({ version, hash, actor: sends[0]!.actor });
        byPath.set(path, revisions);
    }

    for (const {
        path,
        since,
        through,
        writers,
        merges,
        moved
    } of ledger.orderedSaves ?? []) {
        const next = new Map<string, number>();

        for (const { version, hash, actor } of byPath.get(path) ?? []) {
            if (version <= since || version > through) {
                continue;
            }

            // A move can carry another worker's pending edit to this name.
            // With just one sequence the content order is unambiguous.
            // Multiple authors can interleave, even across a device reset.
            const source =
                writers.size === 1 && (moved || !actor)
                    ? writers.keys().next().value
                    : actor;
            const contributions = merges?.get(hash);

            for (const [owner, input] of contributions ?? [
                [source, hash] as const
            ]) {
                // The empty key denotes the already committed base seen on first contact.
                if (owner === "") {
                    continue;
                }

                assert(owner, "unknown writer for " + path);
                const hashes = writers.get(owner);
                assert(
                    hashes,
                    `unexpected writer ${owner} at ${path} version ${version}`
                );

                const start = next.get(owner) ?? 0;

                // A merge can carry forward an earlier contribution. A new
                // raw save of those same bytes must have its own user event.
                if (contributions && hashes[start - 1] === input) {
                    continue;
                }

                const index = hashes.indexOf(input, start);
                assert(
                    index >= 0,
                    `out-of-order save at ${path} version ${version} by ${owner} after ${since}`
                );
                next.set(owner, index + 1);
            }
        }
    }

    for (const { path, since, through, sequences } of ledger.revisions ?? []) {
        assert(
            through !== undefined && through >= since,
            "unfinished revision window"
        );

        const actual = (byPath.get(path) ?? [])
            .filter(({ version }) => version > since && version <= through)
            .map(({ hash }) => hash);

        assert(
            sequences.some(
                (sequence) =>
                    sequence.length === actual.length &&
                    sequence.every((hash, i) => hash === actual[i])
            ),
            `unexpected revisions for ${path} after ${since} through ${through}: ${actual.join(", ")}`
        );
    }
}
