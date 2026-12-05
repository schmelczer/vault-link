import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmptyDatabase } from "../../src/persistence/database";
import {
    applyLocalEvent,
    bindLocalEvent,
    LocalEventType,
    type LocalEvent
} from "../../src/sync-operations/local-events";

const neverIgnored = (): boolean => false;
const noFreshId = (): never => {
    throw new Error("Unexpected identity allocation");
};

test("binding a directory move captures only materialized descendants and leaves inputs unchanged", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest = {
        a: "notes/a.md",
        b: "notes/b.md",
        c: "notes-old/c.md"
    };
    state.documents = {
        a: { observedHash: "a" },
        b: {},
        c: { observedHash: "c" }
    };
    const event: LocalEvent = Object.freeze({
        type: LocalEventType.Move,
        oldPath: "notes",
        relativePath: "archive",
        changeId: "move"
    });
    const before = structuredClone(state);
    const bound = bindLocalEvent(state, event, noFreshId);
    assert.deepEqual(bound.identities, { a: "notes/a.md" });
    assert.deepEqual(state, before);
    assert.equal(event.identities, undefined);
    const applied = applyLocalEvent(state, bound, neverIgnored);
    assert.deepEqual(applied.actualFileManifest, {
        a: "archive/a.md",
        b: "notes/b.md",
        c: "notes-old/c.md"
    });
    assert.deepEqual(state, before);
});

test("a bound deletion follows its identity after the old path is reused", () => {
    const original = createEmptyDatabase("test");
    original.actualFileManifest = { a: "a.md" };
    original.documents.a = { observedHash: "a" };
    const bound = bindLocalEvent(
        original,
        {
            type: LocalEventType.Delete,
            path: "a.md",
            changeId: "delete"
        },
        noFreshId
    );
    const later = structuredClone(original);
    later.actualFileManifest = { a: "moved.md", replacement: "a.md" };
    later.documents.replacement = { observedHash: "new" };
    const applied = applyLocalEvent(later, bound, neverIgnored);
    assert.deepEqual(applied.actualFileManifest, { replacement: "a.md" });
    assert.deepEqual(bound.identities, { a: "a.md" });
});

test("a deferred exclusion retains an absent original base after later remote changes", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest.a = "ignored.md";
    state.documents.a = { observedHash: "hash" };
    state.parentFileManifest.entries.a = "server.md";
    state.excluded = { a: null };
    const bound = bindLocalEvent(
        state,
        {
            type: LocalEventType.Delete,
            path: "ignored.md",
            changeId: "delete"
        },
        noFreshId
    );
    assert.deepEqual(applyLocalEvent(state, bound, () => true).excluded, {
        a: null
    });
});

test("first-contact create binds a portable alias to an unoccupied remote identity", () => {
    const state = createEmptyDatabase("test");
    const event: LocalEvent = {
        type: LocalEventType.Create,
        path: "Notes.md",
        changeId: "create"
    };
    const bound = bindLocalEvent(state, event, noFreshId, {
        remote: "notes.md"
    });
    assert.equal(
        bound.type === LocalEventType.Create && bound.documentId,
        "remote"
    );
    const applied = applyLocalEvent(state, bound, neverIgnored);
    assert.deepEqual(applied.actualFileManifest, { remote: "Notes.md" });
    assert.equal(event.documentId, undefined);
});

test("delete then recreate allocates once and replay is deterministic", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest.old = "a.md";
    state.documents.old = { observedHash: "old" };
    const deletion = bindLocalEvent(
        state,
        {
            type: LocalEventType.Delete,
            path: "a.md",
            changeId: "delete"
        },
        noFreshId
    );
    const deleted = applyLocalEvent(state, deletion, neverIgnored);
    let allocations = 0;
    const creation = bindLocalEvent(
        deleted,
        {
            type: LocalEventType.Create,
            path: "a.md",
            changeId: "create"
        },
        () => {
            allocations++;
            return "new";
        }
    );
    const first = applyLocalEvent(deleted, creation, neverIgnored);
    assert.deepEqual(applyLocalEvent(deleted, creation, neverIgnored), first);
    assert.deepEqual(first.actualFileManifest, { new: "a.md" });
    assert.equal(allocations, 1);
});
