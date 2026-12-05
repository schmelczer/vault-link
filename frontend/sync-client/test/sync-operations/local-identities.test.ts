import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmptyDatabase } from "../../src/persistence/database";
import type { DiskInventory } from "../../src/sync-operations/disk-inventory";
import { reconstructLocalFiles } from "../../src/sync-operations/local-identities";
import { EMPTY_HASH } from "../../src/utils/hash";

const neverIgnored = (): boolean => false;
const noFreshId = (): never => {
    throw new Error("Unexpected identity allocation");
};

const inventory = (
    hashes: Record<string, string>,
    protectedPaths: string[] = []
): DiskInventory => ({
    present: new Set([...Object.keys(hashes), ...protectedPaths]),
    hashes: new Map(Object.entries(hashes)),
    ignoredFiles: new Set(protectedPaths)
});

test("only unique nonempty hash matches infer renames", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest = {
        a: "old.md",
        empty: "old-empty.md",
        b: "b.md",
        c: "c.md"
    };
    state.documents = {
        a: { observedHash: "unique" },
        empty: { observedHash: EMPTY_HASH },
        b: { observedHash: "shared" },
        c: { observedHash: "shared" }
    };
    const before = structuredClone(state);
    let nextId = 0;
    const observed = reconstructLocalFiles(
        state,
        inventory({
            "new.md": "unique",
            "new-empty.md": EMPTY_HASH,
            "new-shared.md": "shared"
        }),
        neverIgnored,
        () => `fresh-${nextId++}`
    );
    assert.deepEqual(observed.actualFileManifest, {
        a: "new.md",
        "fresh-0": "new-empty.md",
        "fresh-1": "new-shared.md"
    });
    assert.deepEqual(state, before);
});

test("two new matching paths prevent a missing identity from being adopted", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest.a = "old.md";
    state.documents.a = { observedHash: "same" };
    let nextId = 0;
    const observed = reconstructLocalFiles(
        state,
        inventory({ "x.md": "same", "y.md": "same" }),
        neverIgnored,
        () => `fresh-${nextId++}`
    );
    assert.deepEqual(observed.actualFileManifest, {
        "fresh-0": "x.md",
        "fresh-1": "y.md"
    });
});

test("missing unmaterialized and ignored documents remain members", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest = {
        remote: "remote.md",
        ignored: "ignored.md",
        removed: "removed.md"
    };
    state.documents = {
        remote: {},
        ignored: { observedHash: "i" },
        removed: { observedHash: "r" }
    };
    const observed = reconstructLocalFiles(
        state,
        inventory({}),
        (path) => path === "ignored.md",
        noFreshId
    );
    assert.deepEqual(observed.actualFileManifest, {
        remote: "remote.md",
        ignored: "ignored.md"
    });
    assert.deepEqual(observed.excluded, { ignored: null });
});

test("protected files retain the exclusion's original merge base", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest.a = "local.md";
    state.documents.a = { observedHash: "old" };
    state.parentFileManifest.entries.a = "later-server.md";
    state.excluded = { a: "original-server.md" };
    const observed = reconstructLocalFiles(
        state,
        inventory({}, ["local.md"]),
        neverIgnored,
        noFreshId
    );
    assert.deepEqual(observed.excluded, { a: "original-server.md" });
    assert.equal(observed.documents.a?.observedHash, "old");
});

test("an edit to a detached base gets a separate identity while restored content stays unmaterialized", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest.a = "local.md";
    state.documents.a = {
        observedHash: "clean",
        base: { vaultUpdateId: null, hash: "clean" }
    };
    state.parentFileManifest.entries.a = "server.md";
    const observed = reconstructLocalFiles(
        state,
        inventory({ "local.md": "edited" }),
        neverIgnored,
        () => "recovered"
    );
    assert.deepEqual(observed.actualFileManifest, {
        a: "server.md",
        recovered: "local.md"
    });
    assert.equal(observed.documents.a?.observedHash, undefined);
    assert.deepEqual(observed.documents.recovered, { observedHash: "edited" });
    assert.equal(state.documents.a.observedHash, "clean");
});

test("a clean detached base and first-contact remote identity need no fresh identity", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest.a = "clean.md";
    state.documents.a = {
        observedHash: "clean",
        base: { vaultUpdateId: null, hash: "clean" }
    };
    const observed = reconstructLocalFiles(
        state,
        inventory({ "clean.md": "clean", "Remote.md": "remote" }),
        neverIgnored,
        noFreshId,
        { a: "clean.md", remote: "remote.md" }
    );
    assert.deepEqual(observed.actualFileManifest, {
        a: "clean.md",
        remote: "Remote.md"
    });
    assert.equal(observed.documents.a?.base?.vaultUpdateId, null);
});

test("a matching application receipt advances the base exactly once after an interrupted write", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest.a = "a.md";
    state.documents.a = {
        observedHash: "local",
        base: { vaultUpdateId: 1, hash: "old" },
        application: {
            base: { vaultUpdateId: 2, hash: "remote" },
            resultHash: "merged"
        }
    };
    const observed = reconstructLocalFiles(
        state,
        inventory({ "a.md": "merged" }),
        neverIgnored,
        noFreshId
    );
    assert.deepEqual(observed.documents.a, {
        observedHash: "merged",
        base: { vaultUpdateId: 2, hash: "remote" }
    });
    assert.deepEqual(
        reconstructLocalFiles(
            observed,
            inventory({ "a.md": "merged" }),
            neverIgnored,
            noFreshId
        ),
        observed
    );
    assert.equal(state.documents.a.application?.resultHash, "merged");
});

test("a mismatched application receipt is cleared while excluded receipts wait for bytes", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest = { a: "edited.md", b: "protected.md" };
    const receipt = {
        base: { vaultUpdateId: 2, hash: "remote" },
        resultHash: "merged"
    };
    state.documents = {
        a: {
            observedHash: "local",
            base: { vaultUpdateId: 1, hash: "old" },
            application: receipt
        },
        b: {
            observedHash: "local",
            base: { vaultUpdateId: 1, hash: "old" },
            application: receipt
        }
    };
    const observed = reconstructLocalFiles(
        state,
        inventory({ "edited.md": "other" }, ["protected.md"]),
        neverIgnored,
        noFreshId
    );
    assert.deepEqual(observed.documents.a, {
        observedHash: "other",
        base: { vaultUpdateId: 1, hash: "old" }
    });
    assert.deepEqual(observed.documents.b?.application, receipt);
});
