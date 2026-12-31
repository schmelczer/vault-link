import { parseRelativePath } from "../../src/domain";
import { testId } from "../values";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    checkpointHeader,
    checkpointRows,
    replayCheckpoint
} from "../../src/persistence/rows";
import { createEmptySyncState } from "../../src/persistence/state";

test("full replacement emits removals while a delta visits only changed IDs", () => {
    const previous = createEmptySyncState("vault");
    previous.docs[testId("removed")] = { path: parseRelativePath("old.md") };

    const next = createEmptySyncState("vault");
    next.docs[testId("added")] = { path: parseRelativePath("new.md") };

    const rows = [...checkpointRows(next, undefined, previous)];
    const delta = [
        ...checkpointRows(next, new Set([testId("removed")]), previous)
    ];

    assert.deepEqual(delta, [{ id: testId("removed") }]);
    assert.deepEqual(
        replayCheckpoint(checkpointHeader(next), rows, previous),
        next
    );
});

test("replay rejects tables in a header and IDs inherited from Object", () => {
    const state = createEmptySyncState("vault");
    const header = checkpointHeader(state);
    const invalid = { id: "__proto__" };

    assert.throws(() => replayCheckpoint(state, []), /checkpoint header/u);
    assert.throws(() => replayCheckpoint(header, [invalid]), /document ID/u);
    assert.throws(
        () => [...checkpointRows(state, new Set([invalid.id]))],
        /document ID/u
    );
});
