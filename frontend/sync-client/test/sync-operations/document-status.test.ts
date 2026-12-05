import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createEmptyDatabase,
    type StoredDatabase
} from "../../src/persistence/database";
import {
    PushContentType,
    SyncEventType
} from "../../src/services/protocol-types";
import {
    isDocumentUpToDate,
    type DocumentStatusContext
} from "../../src/sync-operations/document-status";

test("a scanned materialized file with matching content and membership is current", () => {
    const state = currentState();
    const before = structuredClone(state);
    assert.equal(isDocumentUpToDate(state, "note.md", context()), true);
    assert.equal(isDocumentUpToDate(state, "missing.md", context()), false);
    assert.deepEqual(state, before);
});

test("initialization, a complete scan, and an eligible unnotified path are required", () => {
    const state = currentState();
    for (const overrides of [
        { hasScanned: false },
        { pendingPaths: new Set(["note.md"]) },
        { ignoredFiles: new Set(["note.md"]) },
        { isIgnored: (): boolean => true }
    ]) {
        assert.equal(
            isDocumentUpToDate(state, "note.md", context(overrides)),
            false
        );
    }

    delete state.lastSeenUpdateId;
    assert.equal(isDocumentUpToDate(state, "note.md", context()), false);
});

test("presence, a matching content base and incorporated membership are all required", () => {
    const mutations: ((state: StoredDatabase) => void)[] = [
        (state): void => {
            delete state.documents.a;
        },
        (state): void => {
            state.documents.a = {};
        },
        (state): void => {
            state.documents.a = { observedHash: "hash" };
        },
        (state): void => {
            state.documents.a = {
                observedHash: "",
                base: { vaultUpdateId: 1, hash: "hash" }
            };
        },
        (state): void => {
            state.documents.a = {
                observedHash: "edit",
                base: { vaultUpdateId: 1, hash: "hash" }
            };
        },
        (state): void => {
            delete state.parentFileManifest.entries.a;
        },
        (state): void => {
            state.parentFileManifest.entries.a = "remote.md";
        }
    ];
    for (const mutate of mutations) {
        const state = currentState();
        mutate(state);
        assert.equal(isDocumentUpToDate(state, "note.md", context()), false);
    }
});

test("a deferred remote head is current only when it is no newer than the base", () => {
    for (const version of [0, 1, 2]) {
        const state = currentState();
        state.documents.a = {
            observedHash: "hash",
            base: { vaultUpdateId: 1, hash: "hash" },
            remote: { vaultUpdateId: version, contentSize: 4 }
        };
        assert.equal(
            isDocumentUpToDate(state, "note.md", context()),
            version <= 1
        );
        state.documents.a.base = { vaultUpdateId: null, hash: "hash" };
        assert.equal(
            isDocumentUpToDate(state, "note.md", context()),
            version === 0
        );
    }
});

test("only a content request for this identity makes its otherwise current content pending", () => {
    for (const documentId of ["a", "other"]) {
        const state = currentState();
        state.pending = {
            type: SyncEventType.Content,
            documentId,
            hash: "hash",
            request: {
                requestId: "request",
                parentVersionId: 1,
                content: { type: PushContentType.Snapshot, value: "" }
            }
        };
        assert.equal(
            isDocumentUpToDate(state, "note.md", context()),
            documentId !== "a"
        );
    }
});

test("a pending manifest is current only when this document's submitted path matches its base", () => {
    const manifests: Record<string, string>[] = [
        { a: "note.md" },
        { a: "moved.md" },
        {}
    ];
    for (const entries of manifests) {
        const state = currentState();
        state.pending = {
            type: SyncEventType.FileManifest,
            request: { requestId: "request", parentFileManifestId: 1, entries }
        };
        assert.equal(
            isDocumentUpToDate(state, "note.md", context()),
            entries.a === "note.md"
        );
    }
});

function currentState(): StoredDatabase {
    const state = createEmptyDatabase("test");
    state.lastSeenUpdateId = 1;
    state.actualFileManifest.a = "note.md";
    state.parentFileManifest = { fileManifestId: 1, entries: { a: "note.md" } };
    state.documents.a = {
        observedHash: "hash",
        base: { vaultUpdateId: 1, hash: "hash" }
    };
    return state;
}

function context(
    overrides: Partial<DocumentStatusContext> = {}
): DocumentStatusContext {
    return {
        hasScanned: true,
        pendingPaths: new Set(),
        ignoredFiles: new Set(),
        isIgnored: () => false,
        ...overrides
    };
}
