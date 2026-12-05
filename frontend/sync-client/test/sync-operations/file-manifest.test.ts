import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmptyDatabase } from "../../src/persistence/database";
import { reconcileFileManifest } from "../../src/sync-operations/file-manifest";

test("path reconciliation returns independent local state while retaining an ignored occupant's original base", () => {
    const state = createEmptyDatabase("test");
    state.parentFileManifest = {
        fileManifestId: 1,
        entries: { a: "original.md" }
    };
    state.actualFileManifest.a = "ignored.md";
    state.documents.a = {
        observedHash: "local",
        base: { vaultUpdateId: 1, hash: "base" }
    };
    const before = structuredClone(state);
    const remote = Object.freeze({
        fileManifestId: 2,
        entries: Object.freeze({ a: "remote.md" })
    });
    const result = reconcileFileManifest(
        state,
        remote,
        (path) => path === "ignored.md",
        new Set()
    );
    assert.deepEqual(result.actualFileManifest, { a: "ignored.md" });
    assert.deepEqual(result.excluded, { a: "original.md" });
    assert.deepEqual(result.parentFileManifest, remote);
    assert.deepEqual(state, before);
    result.actualFileManifest.a = "later.md";
    result.documents.a = { observedHash: "later" };
    assert.deepEqual(state, before);
});

test("a detached clean survivor follows restored deletion while a new unsent document remains local", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest = { detached: "old.md", unsent: "new.md" };
    state.documents = {
        detached: {
            observedHash: "clean",
            base: { vaultUpdateId: null, hash: "clean" }
        },
        unsent: { observedHash: "new" }
    };
    const result = reconcileFileManifest(
        state,
        { fileManifestId: 1, entries: {} },
        () => false,
        new Set()
    );
    assert.deepEqual(result.actualFileManifest, { unsent: "new.md" });
    assert.deepEqual(state.actualFileManifest, {
        detached: "old.md",
        unsent: "new.md"
    });
});

test("leaving exclusion compares against the saved original path rather than a later server manifest", () => {
    const state = createEmptyDatabase("test");
    state.parentFileManifest = {
        fileManifestId: 2,
        entries: { a: "remote.md" }
    };
    state.actualFileManifest.a = "local.md";
    state.documents.a = { observedHash: "local" };
    state.excluded = { a: "original.md" };
    const before = structuredClone(state);
    const result = reconcileFileManifest(
        state,
        { fileManifestId: 2, entries: { a: "remote.md" } },
        () => false,
        new Set()
    );
    assert.deepEqual(result.actualFileManifest, { a: "remote.md" });
    assert.equal(result.excluded?.a, undefined);
    assert.deepEqual(state, before);
});
