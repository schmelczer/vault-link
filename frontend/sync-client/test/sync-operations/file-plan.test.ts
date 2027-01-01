import assert from "node:assert/strict";
import { test } from "node:test";
import { parseStateTag, parseVaultUpdateId } from "../../src/domain";
import {
    createEmptySyncState,
    observedFile
} from "../../src/persistence/state";
import { planFiles } from "../../src/sync-operations/file-plan";
import type { Manifest } from "../../src/sync-operations/manifest";
import { setSyncBase, vaultDoc } from "../test-helpers";
import { testHash } from "../values";

test("plan the complete folder from the last sync, local edits and server snapshot", async () => {
    const state = createEmptySyncState("vault");
    const edited = vaultDoc("a", "draft.md", 1, "one");
    const removed = vaultDoc("b", "old.md", 2, "two");
    const kept = vaultDoc("c", "keep.md", 3, "three");
    const blocked = vaultDoc("d", "private.md", 4, "four");

    for (const doc of [edited, removed, kept, blocked]) {
        state.docs[doc.documentId] = observedFile(
            doc.path,
            doc.contentHash,
            {}
        );
        setSyncBase(state, doc);
    }

    const local = state.docs[kept.documentId];
    assert.equal(local?.kind, "present");
    local.observedHash = testHash("offline edit");

    const updated = vaultDoc("a", "final.md", 5, "new");
    const created = vaultDoc("e", "draft.md", 6, "replacement");
    const manifest: Manifest = {
        headEventId: parseVaultUpdateId(6),
        stateTag: parseStateTag("6:current"),
        blockedIds: new Set([blocked.documentId]),
        blockedPaths: new Set([blocked.path]),
        remoteDocs: {
            [updated.documentId]: updated,
            [created.documentId]: created
        }
    };
    const before = structuredClone({ state, manifest });

    const plan = await planFiles(state, manifest);

    assert.deepEqual(plan.forks, new Set([kept.documentId]));
    assert.deepEqual(
        plan.updates.map((edit) => edit.id),
        [edited.documentId]
    );
    assert.deepEqual(
        plan.pathChanges.map((change) => [change.kind, change.id]),
        [
            ["move", edited.documentId],
            ["delete", removed.documentId]
        ]
    );
    assert.equal(plan.paths[edited.documentId], updated.path);
    assert.deepEqual(
        plan.creates.map((create) => create.path),
        [edited.path]
    );
    assert.equal(plan.transfers, 2);
    assert.deepEqual({ state, manifest }, before);
});
