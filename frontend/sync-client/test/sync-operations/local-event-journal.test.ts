import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmptyDatabase } from "../../src/persistence/database";
import { LocalChangesDuringReconciliation } from "../../src/errors/errors";
import {
    LocalEventType,
    type LocalEvent
} from "../../src/sync-operations/local-events";
import { LocalEventJournal } from "../../src/sync-operations/local-event-journal";
import { awaitAll } from "../../src/utils/await-all";

test("a planning revision stays invalid after its events have been consumed by a scan", async () => {
    const state = createEmptyDatabase("test");
    const journal = new LocalEventJournal(
        async () => structuredClone(state),
        () => undefined,
        { entries: [], save: async (): Promise<void> => undefined }
    );
    const planningLocalEventRevision = journal.revision;
    await journal.record({
        type: LocalEventType.Create,
        path: "user.md",
        changeId: "create"
    });
    journal.entries.splice(0);

    assert.throws(() => {
        journal.assertRevision(planningLocalEventRevision);
    }, LocalChangesDuringReconciliation);
    assert.doesNotThrow(() => {
        journal.assertRevision(journal.revision);
    });
});

test("flush waits for an event recorded while an earlier event is being saved", async () => {
    const state = createEmptyDatabase("test");
    const firstSaving = Promise.withResolvers<undefined>();
    const secondSaving = Promise.withResolvers<undefined>();
    const releaseFirst = Promise.withResolvers<undefined>();
    const releaseSecond = Promise.withResolvers<undefined>();
    const persisted: LocalEvent[][] = [];
    let saves = 0;
    const journal = new LocalEventJournal(
        async () => structuredClone(state),
        () => undefined,
        {
            entries: [],
            save: async (events): Promise<void> => {
                if (++saves === 1) {
                    firstSaving.resolve(undefined);
                    await releaseFirst.promise;
                } else {
                    secondSaving.resolve(undefined);
                    await releaseSecond.promise;
                }

                persisted.push(events);
            }
        }
    );
    const first = journal.record({
        type: LocalEventType.Create,
        path: "a.md",
        changeId: "a"
    });
    await firstSaving.promise;
    let flushed = false;
    const flushing = journal.flush().then(() => {
        flushed = true;
    });
    const second = journal.record({
        type: LocalEventType.Create,
        path: "b.md",
        changeId: "b"
    });
    releaseFirst.resolve(undefined);
    await secondSaving.promise;
    await Promise.resolve();
    assert.equal(flushed, false);
    releaseSecond.resolve(undefined);
    await awaitAll([first, second, flushing]);

    assert.equal(flushed, true);
    assert.deepEqual(
        persisted.at(-1)?.map((event) => event.changeId),
        ["a", "b"]
    );
    const batch = await journal.readBatchAfter(state);
    assert.equal(batch.revision, journal.revision);
});

test("flush retries identity attribution after a failed state reload", async () => {
    const state = createEmptyDatabase("test");
    state.lastSeenUpdateId = 0;
    state.actualFileManifest.a = "a.md";
    state.documents.a = { observedHash: "hash" };
    let reads = 0;
    const persisted: LocalEvent[][] = [];
    const journal = new LocalEventJournal(
        async () => {
            if (++reads === 1) {
                throw new Error("uncertain reload");
            }

            return structuredClone(state);
        },
        () => undefined,
        {
            entries: [],
            save: async (events): Promise<void> => {
                persisted.push(events);
            }
        }
    );
    const event: LocalEvent = {
        type: LocalEventType.Move,
        oldPath: "a.md",
        relativePath: "user.md",
        changeId: "move"
    };
    await assert.rejects(journal.record(event), /uncertain reload/);
    await journal.flush();

    assert.equal(event.identities, undefined);
    assert.deepEqual(journal.entries[0]?.identities, { a: "a.md" });
    assert.deepEqual(persisted.at(-1)?.[0]?.identities, { a: "a.md" });
    assert.deepEqual(state.actualFileManifest, { a: "a.md" });
});

test("queued notifications bind against earlier notifications before paths are reused", async () => {
    const state = createEmptyDatabase("test");
    state.lastSeenUpdateId = 0;
    state.actualFileManifest.original = "a.md";
    state.documents.original = { observedHash: "hash" };
    const journal = new LocalEventJournal(
        async () => structuredClone(state),
        () => undefined,
        { entries: [], save: async (): Promise<void> => undefined },
        () => "replacement"
    );
    await awaitAll([
        journal.record({
            type: LocalEventType.Move,
            oldPath: "a.md",
            relativePath: "b.md",
            changeId: "first"
        }),
        journal.record({
            type: LocalEventType.Create,
            path: "a.md",
            changeId: "second"
        }),
        journal.record({
            type: LocalEventType.Move,
            oldPath: "b.md",
            relativePath: "c.md",
            changeId: "third"
        })
    ]);
    assert.deepEqual(journal.entries[0]?.identities, { original: "a.md" });
    const [, created] = journal.entries;
    assert.equal(
        created?.type === LocalEventType.Create && created.documentId,
        "replacement"
    );
    assert.deepEqual(journal.entries[2]?.identities, { original: "b.md" });
});

test("retrying a notification save keeps the identity already allocated for that notification", async () => {
    const state = createEmptyDatabase("test");
    state.lastSeenUpdateId = 0;
    let allocations = 0;
    let saves = 0;
    const journal = new LocalEventJournal(
        async () => structuredClone(state),
        () => undefined,
        {
            entries: [],
            save: async (): Promise<void> => {
                if (++saves === 1) {
                    throw new Error("save failed");
                }
            }
        },
        () => `new-${++allocations}`
    );
    await assert.rejects(
        journal.record({
            type: LocalEventType.Create,
            path: "a.md",
            changeId: "create"
        }),
        /save failed/
    );
    await journal.flush();
    assert.equal(allocations, 1);
    const [created] = journal.entries;
    assert.equal(
        created?.type === LocalEventType.Create && created.documentId,
        "new-1"
    );
});

test("notifications before bootstrap stay unbound for first-contact identity adoption", async () => {
    const state = createEmptyDatabase("test");
    const journal = new LocalEventJournal(
        async () => structuredClone(state),
        () => undefined,
        { entries: [], save: async (): Promise<void> => undefined },
        () => {
            throw new Error("Cannot allocate before bootstrap");
        }
    );
    await journal.record({
        type: LocalEventType.Create,
        path: "a.md",
        changeId: "create"
    });
    const [created] = journal.entries;
    assert.equal(
        created?.type === LocalEventType.Create && created.documentId,
        undefined
    );
});
