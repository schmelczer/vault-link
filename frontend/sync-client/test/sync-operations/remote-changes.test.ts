import assert from "node:assert/strict";
import { test } from "node:test";
import { PermanentSyncError } from "../../src/errors/errors";
import type { EventBatch } from "../../src/services/types/EventBatch";
import type { EventRecord } from "../../src/services/types/EventRecord";
import {
    foldRemoteEventBatch,
    RemoteHistoryReader,
    type RemoteChanges
} from "../../src/sync-operations/remote-changes";

test("an empty terminal page retains deferred remote content without sharing mutable state", () => {
    const initial = remote();
    initial.heads.deferred = { vaultUpdateId: 9, contentSize: 12 };
    const next = foldRemoteEventBatch(initial, page([], 0));
    assert.deepEqual(next, initial);
    next.manifest.entries.changed = "changed.md";
    const { deferred } = next.heads;
    assert(deferred);
    deferred.contentSize = 0;
    assert.deepEqual(initial, {
        manifest: { fileManifestId: 0, entries: {} },
        cursor: 0,
        heads: { deferred: { vaultUpdateId: 9, contentSize: 12 } }
    });
});

test("folding keeps only the latest manifest and content version, including deferred heads", () => {
    const initial = remote();
    initial.heads.kept = { vaultUpdateId: 30, contentSize: 300 };
    const events = [
        manifestEvent(1, 8, { a: "before.md" }),
        contentEvent(2, "a", 20),
        manifestEvent(3, 9, { a: "final.md" }),
        contentEvent(4, "a", 21),
        manifestEvent(5, 7, { a: "stale.md" }),
        contentEvent(6, "a", 19),
        contentEvent(7, "kept", 29)
    ];
    const next = foldRemoteEventBatch(initial, page(events, 7));
    assert.deepEqual(next, {
        manifest: { fileManifestId: 9, entries: { a: "final.md" } },
        cursor: 7,
        heads: {
            kept: { vaultUpdateId: 30, contentSize: 300 },
            a: { vaultUpdateId: 21, contentSize: 21 }
        }
    });
    assert.deepEqual(initial.manifest.entries, {});
    next.manifest.entries.a = "mutated.md";
    assert.deepEqual(events[2], manifestEvent(3, 9, { a: "final.md" }));
});

test("content heads contain only version and size metadata", () => {
    const event = contentEvent(1, "a", 10);
    assert.equal(event.type, "content");
    Object.assign(event.document, { contentBase64: "private", cursors: [1] });

    assert.deepEqual(foldRemoteEventBatch(remote(), page([event], 1)).heads, {
        a: { vaultUpdateId: 10, contentSize: 10 }
    });
});

test("every partition of an event stream produces the same final snapshot", () => {
    const events = [
        contentEvent(1, "a", 1),
        manifestEvent(2, 2, { a: "first.md" }),
        contentEvent(3, "a", 3),
        manifestEvent(4, 4, { a: "last.md" })
    ];
    const expected = foldRemoteEventBatch(remote(), page(events, 4));
    for (let boundaries = 0; boundaries < 8; boundaries++) {
        let previous = remote();
        let start = 0;
        for (let end = 1; end <= events.length; end++) {
            if (end === events.length || boundaries & (1 << (end - 1))) {
                previous = foldRemoteEventBatch(
                    previous,
                    page(events.slice(start, end), 4)
                );
                start = end;
            }
        }

        assert.deepEqual(previous, expected, `Partition ${boundaries}`);
    }
});

test("repeated events and overlapping pages never replace newer state", () => {
    for (let cursor = 1; cursor <= 4; cursor++) {
        const initial = remote(cursor);
        initial.heads.a = { vaultUpdateId: 100, contentSize: 100 };
        const duplicates = Array.from({ length: cursor }, (_, index) =>
            contentEvent(index + 1, "a", 999)
        );
        const next = foldRemoteEventBatch(
            initial,
            page([...duplicates, contentEvent(cursor + 1, "b", 7)], cursor + 1)
        );
        assert.deepEqual(next.heads, {
            a: { vaultUpdateId: 100, contentSize: 100 },
            b: { vaultUpdateId: 7, contentSize: 7 }
        });
        const repeated = foldRemoteEventBatch(
            next,
            page([contentEvent(cursor + 1, "b", 999)], cursor + 1)
        );
        assert.deepEqual(repeated, next);
    }
});

test("a missing event anywhere in a page rejects the whole fold without changing its input", () => {
    for (let cursor = 0; cursor < 4; cursor++) {
        for (let missing = 1; missing <= 4; missing++) {
            const initial = remote(cursor);
            const before = structuredClone(initial);
            const events = Array.from({ length: 3 }, (_, index) => {
                const offset = index + 1 < missing ? index + 1 : index + 2;
                return contentEvent(cursor + offset, "a", offset);
            });
            assert.throws(
                () =>
                    foldRemoteEventBatch(
                        initial,
                        page(events, cursor + 4, cursor + 4)
                    ),
                PermanentSyncError
            );
            assert.deepEqual(initial, before);
        }
    }
});

test("incomplete, inconsistent and nonprogressing page cursors are rejected", () => {
    const invalid = [
        page([], 1, 0),
        page([], 0, 1),
        page([contentEvent(1, "a", 1)], 0, 1),
        page([contentEvent(1, "a", 1)], 2, 2),
        page([contentEvent(1, "a", 1)], 1, 0)
    ];
    for (const batch of invalid) {
        assert.throws(
            () => foldRemoteEventBatch(remote(), batch),
            PermanentSyncError
        );
    }
});

test("the reader requests successive cursors and returns only the final remote state", async () => {
    const cursors: number[] = [];
    const reader = new RemoteHistoryReader({
        getEvents: async (cursor): Promise<EventBatch> => {
            cursors.push(cursor);
            return cursor === 0
                ? page([manifestEvent(1, 1, { a: "temporary.md" })], 2)
                : page([manifestEvent(2, 2, { a: "final.md" })], 2);
        }
    });
    const initial = remote();
    const next = await reader.read(initial);
    assert.deepEqual(cursors, [0, 1]);
    assert.deepEqual(next.manifest.entries, { a: "final.md" });
    assert.deepEqual(initial, remote());
});

test("a supplied first page avoids refetching it and follows a growing server head", async () => {
    const cursors: number[] = [];
    const reader = new RemoteHistoryReader({
        getEvents: async (cursor): Promise<EventBatch> => {
            cursors.push(cursor);
            return page([contentEvent(2, "a", 2), contentEvent(3, "a", 3)], 3);
        }
    });
    const next = await reader.read(
        remote(),
        page([contentEvent(1, "a", 1)], 2)
    );
    assert.deepEqual(cursors, [1]);
    assert.equal(next.cursor, 3);
    assert.deepEqual(next.heads.a, { vaultUpdateId: 3, contentSize: 3 });
});

test("an interrupted pagination restarts at the incorporated cursor", async () => {
    const cursors: number[] = [];
    let failed = false;
    const reader = new RemoteHistoryReader({
        getEvents: async (cursor): Promise<EventBatch> => {
            cursors.push(cursor);
            if (cursor === 1 && !failed) {
                failed = true;
                throw new Error("interrupted fetch");
            }

            return page([contentEvent(cursor + 1, "a", cursor + 1)], 2);
        }
    });
    const initial = remote();
    await assert.rejects(reader.read(initial), /interrupted fetch/u);
    assert.deepEqual(initial, remote());
    assert.equal((await reader.read(initial)).cursor, 2);
    assert.deepEqual(cursors, [0, 1, 0, 1]);
});

test("an invalid page stops pagination before making another request", async () => {
    let requests = 0;
    const reader = new RemoteHistoryReader({
        getEvents: async (): Promise<EventBatch> => {
            requests++;
            return page([], 0);
        }
    });
    await assert.rejects(
        reader.read(remote(), page([], 2)),
        PermanentSyncError
    );
    assert.equal(requests, 0);
});

function remote(cursor = 0): RemoteChanges {
    return { manifest: { fileManifestId: 0, entries: {} }, cursor, heads: {} };
}

function page(
    events: EventRecord[],
    headEventId: number,
    endEventId = events.at(-1)?.eventId ?? 0
): EventBatch {
    return { events, headEventId, endEventId };
}

function contentEvent(
    eventId: number,
    documentId: string,
    version: number
): EventRecord {
    return {
        type: "content",
        eventId,
        requestId: `request-${eventId}`,
        document: {
            documentId,
            vaultUpdateId: version,
            contentSize: version,
            updatedDate: "2026-10-26T00:00:00Z",
            userId: "user",
            deviceId: "device"
        }
    };
}

function manifestEvent(
    eventId: number,
    fileManifestId: number,
    entries: Record<string, string>
): EventRecord {
    return {
        type: "fileManifest",
        eventId,
        requestId: `request-${eventId}`,
        fileManifest: { fileManifestId, entries }
    };
}
