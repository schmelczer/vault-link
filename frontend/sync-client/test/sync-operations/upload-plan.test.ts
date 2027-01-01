import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRelativePath } from "../../src/domain";
import {
    createEmptySyncState,
    observedFile,
    type SyncState
} from "../../src/persistence/state";
import { planUploads } from "../../src/sync-operations/upload-plan";
import { vaultDoc } from "../test-helpers";
import { testHash } from "../values";

const a = vaultDoc("a", "a.md", 1, "A");
const b = vaultDoc("b", "b.md", 2, "B");
const c = vaultDoc("c", "c.md", 3, "C");

test("a move chain stages all new bytes before deleting the file at the destination", () => {
    const state = threeDocuments();
    state.docs[a.documentId] = observedFile(b.path, testHash("edited A"), {});
    state.docs[b.documentId] = observedFile(c.path, testHash("edited B"), {});

    const { steps, destination } = planUploads(state, new Map());

    assert.deepEqual(
        steps.map((step) => [step.kind, step.path, destination(step, state)]),
        [
            ["stage", "c.md", "b.md"],
            ["stage", "b.md", "a.md"],
            ["delete", "c.md", null],
            ["rename", "c.md", "c.md"],
            ["rename", "b.md", "b.md"]
        ]
    );
});

test("a blocked move holds its dependents but leaves unrelated uploads free", () => {
    const state = threeDocuments();
    state.docs[a.documentId] = observedFile(b.path, testHash("edited A"), {});
    state.docs[b.documentId] = {
        ...observedFile(parseRelativePath("free.md"), b.contentHash, {}),
        baseContent: { version: b.contentVersion, hash: b.contentHash }
    };
    state.docs[c.documentId] = observedFile(c.path, testHash("edited C"), {});
    const deferred = new Map([[b.documentId, { kind: "protected" }]] as const);

    const { steps, blocked } = planUploads(state, deferred);

    assert.deepEqual([...deferred.keys()], [b.documentId]);
    assert.deepEqual(
        new Set([...blocked].map((move) => move.id)),
        new Set([a.documentId, b.documentId])
    );
    assert.deepEqual(
        steps.map((step) => step.path),
        ["c.md"]
    );
});

function threeDocuments(): SyncState {
    const state = createEmptySyncState("test");

    for (const doc of [a, b, c]) {
        state.remoteDocs[doc.documentId] = doc;
    }

    return state;
}
