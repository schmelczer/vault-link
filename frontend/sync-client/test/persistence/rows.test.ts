import { parseRelativePath } from "../../src/domain";
import { testId } from "../values";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    checkpointHeader,
    checkpointRows,
    readCheckpoint
} from "../../src/persistence/rows";
import { createEmptySyncState } from "../../src/persistence/state";

test("full replacement emits removals while a delta visits only changed IDs", () => {
    const previous = createEmptySyncState("vault");
    previous.docs[testId("removed")] = {
        kind: "reserved",
        path: parseRelativePath("old.md")
    };

    const next = createEmptySyncState("vault");
    next.docs[testId("added")] = {
        kind: "reserved",
        path: parseRelativePath("new.md")
    };

    const rows = [...checkpointRows(next, undefined, previous)];
    const delta = [
        ...checkpointRows(next, new Set([testId("removed")]), previous)
    ];

    assert.deepEqual(delta, [{ id: testId("removed") }]);
    assert.deepEqual(rows, [
        { id: testId("added"), doc: next.docs[testId("added")] },
        { id: testId("removed") }
    ]);
    assert.deepEqual(previous.docs[testId("removed")]?.path, "old.md");
});

test("a loaded index tracks additions, replacements and cleared receipts", () => {
    const state = createEmptySyncState("vault");
    const id = testId("note");
    const doc = {
        kind: "reserved" as const,
        path: parseRelativePath("note.md")
    };
    state.docs[id] = doc;
    state.inFlight = { [id]: { kind: "delete" } };

    const { sync, index } = readCheckpoint(checkpointHeader(state), [
        ...checkpointRows(state)
    ]);

    assert.deepEqual(sync, state);
    assert.deepEqual(index.counts, { docs: 1, remoteDocs: 0, inFlight: 1 });

    index.update({ id, doc });
    index.update({
        id: testId("other"),
        doc: { kind: "reserved", path: parseRelativePath("other.md") }
    });

    assert.deepEqual(index.counts, { docs: 2, remoteDocs: 0, inFlight: 0 });

    index.update({ id });

    assert.deepEqual(index.counts, { docs: 1, remoteDocs: 0, inFlight: 0 });
    assert.deepEqual(sync, state);
});

test("rejects obsolete directory history without mutating the header", () => {
    const state = createEmptySyncState("vault");
    const header = {
        ...checkpointHeader(state),
        folderOrigins: { "Notes (conflict 1)": "Notes" }
    };

    assert.throws(() => readCheckpoint(header, []), /checkpoint header/u);
    assert.ok(Object.hasOwn(header, "folderOrigins"));
});

test("reading rejects tables in a header and IDs inherited from Object", () => {
    const state = createEmptySyncState("vault");
    const header = checkpointHeader(state);
    const invalid = { id: "__proto__" };

    assert.throws(() => readCheckpoint(state, []), /checkpoint header/u);
    assert.throws(() => readCheckpoint(header, [invalid]), /document ID/u);
    assert.throws(
        () => [...checkpointRows(state, new Set([invalid.id]))],
        /document ID/u
    );
});

test("checkpoint decoding rejects malformed rows even when the counts match", () => {
    const id = testId("note");
    const state = createEmptySyncState("vault");
    const header = checkpointHeader(state);
    const counts = { docs: 1, remoteDocs: 0, inFlight: 1 };
    const doc = { kind: "reserved", path: "note.md" };
    const row = { id, doc, operation: { kind: "delete" } };

    for (const invalid of [
        { ...row, doc: new Map() },
        { ...row, doc: { path: "note.md" } },
        { ...row, doc: { ...doc, kind: "absent" } },
        { ...row, doc: { ...doc, kind: "present" } },
        { ...row, doc: { kind: "reserved" } },
        { ...row, doc: { ...doc, publicationId: "unexpected" } },
        { ...row, operation: { kind: "delete", path: "other.md" } },
        {
            ...row,
            operation: {
                kind: "move",
                from: "note.md",
                path: "new.md",
                expectedHash: "a".repeat(64),
                recoverable: true,
                requestId: "invalid"
            }
        },
        {
            ...row,
            operation: {
                kind: "write",
                path: "note.md",
                resultHash: "a".repeat(64),
                base: { version: 3, hash: "a".repeat(64) },
                baseVersion: 2
            }
        }
    ]) {
        assert.throws(
            () => readCheckpoint({ ...header, counts }, [invalid]),
            /Invalid/u
        );
    }

    assert.throws(
        () => readCheckpoint({ ...header, counts }, [row, row]),
        /Duplicate/u
    );
    assert.throws(
        () =>
            readCheckpoint(
                { ...header, counts: { ...counts, remoteDocs: -1 } },
                [row]
            ),
        /row counts/u
    );
});
