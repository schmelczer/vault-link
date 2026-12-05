import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createEmptyDatabase,
    type PendingRequest
} from "../../src/persistence/database";
import {
    PushContentType,
    SyncEventType,
    UpdateResponseType
} from "../../src/services/protocol-types";
import {
    applyUploadReply,
    selectContentUploadCandidates
} from "../../src/sync-operations/upload-state";

const contentPending: Extract<PendingRequest, { type: SyncEventType.Content }> =
    {
        type: SyncEventType.Content,
        documentId: "a",
        hash: "sent-hash",
        request: {
            requestId: "content-request",
            parentVersionId: 3,
            content: { type: PushContentType.Snapshot, value: "c2VudA==" }
        }
    };
const manifestPending: Extract<
    PendingRequest,
    { type: SyncEventType.FileManifest }
> = {
    type: SyncEventType.FileManifest,
    request: {
        requestId: "manifest-request",
        parentFileManifestId: 3,
        entries: { a: "sent.md" }
    }
};
const remoteHead = {
    documentId: "a",
    vaultUpdateId: 7,
    contentSize: 4,
    userId: "user",
    deviceId: "device",
    updatedDate: "2026-01-01T00:00:00Z"
};

test("content acknowledgement advances the sent base while preserving later local edits", () => {
    const state = createEmptyDatabase("test");
    state.lastSeenUpdateId = 5;
    state.pending = contentPending;
    state.actualFileManifest.a = "renamed-after-send.md";
    state.documents.a = {
        base: { vaultUpdateId: 3, hash: "base-hash" },
        observedHash: "edited-after-send",
        remote: { vaultUpdateId: 6, contentSize: 10 }
    };
    const before = structuredClone(state);
    const result = applyUploadReply(state, {
        type: SyncEventType.Content,
        pending: contentPending,
        response: { type: UpdateResponseType.Accepted, ...remoteHead }
    });

    assert.equal(result.type, "accepted");
    assert.deepEqual(result.state.documents.a, {
        base: { vaultUpdateId: 7, hash: "sent-hash" },
        observedHash: "edited-after-send"
    });
    assert.deepEqual(result.state.actualFileManifest, {
        a: "renamed-after-send.md"
    });
    assert.equal(result.state.lastSeenUpdateId, 5);
    assert.equal(result.state.pending, undefined);
    assert.deepEqual(state, before);
});

test("content acknowledgement never restores membership deleted after submission", () => {
    const state = createEmptyDatabase("test");
    state.pending = contentPending;
    const result = applyUploadReply(state, {
        type: SyncEventType.Content,
        pending: contentPending,
        response: { type: UpdateResponseType.Accepted, ...remoteHead }
    });

    assert.equal(result.type, "accepted");
    assert.deepEqual(result.state.actualFileManifest, {});
    assert.deepEqual(result.state.documents.a, {
        base: { vaultUpdateId: 7, hash: "sent-hash" }
    });
});

test("manifest acknowledgement records sent entries instead of newer local paths", () => {
    const state = createEmptyDatabase("test");
    state.pending = manifestPending;
    state.actualFileManifest = { a: "changed-again.md", b: "new.md" };
    const before = structuredClone(state);
    const result = applyUploadReply(state, {
        type: SyncEventType.FileManifest,
        pending: manifestPending,
        response: { type: UpdateResponseType.Accepted, fileManifestId: 7 }
    });

    assert.equal(result.type, "accepted");
    assert.deepEqual(result.state.parentFileManifest, {
        fileManifestId: 7,
        entries: { a: "sent.md" }
    });
    assert.deepEqual(result.state.actualFileManifest, state.actualFileManifest);
    assert.equal(result.state.pending, undefined);
    assert.deepEqual(state, before);
    result.state.parentFileManifest.entries.a = "independent.md";
    assert.equal(manifestPending.request.entries.a, "sent.md");
});

test("stale content replies defer clearing the request until remote reconciliation", () => {
    const state = createEmptyDatabase("test");
    state.pending = contentPending;
    state.parentFileManifest = {
        fileManifestId: 5,
        entries: { a: "local.md" }
    };
    const before = structuredClone(state);
    const result = applyUploadReply(state, {
        type: SyncEventType.Content,
        pending: contentPending,
        response: { type: UpdateResponseType.StaleBase, ...remoteHead }
    });

    assert.deepEqual(result, {
        type: "stale",
        manifest: state.parentFileManifest,
        options: {
            clearPending: true,
            heads: { a: { vaultUpdateId: 7, contentSize: 4 } }
        }
    });
    assert.deepEqual(state, before);
});

test("stale manifests return the received namespace without advancing saved state", () => {
    const state = createEmptyDatabase("test");
    state.pending = manifestPending;
    const before = structuredClone(state);
    const result = applyUploadReply(state, {
        type: SyncEventType.FileManifest,
        pending: manifestPending,
        response: {
            type: UpdateResponseType.StaleBase,
            fileManifestId: 7,
            entries: { a: "remote.md", b: "other.md" }
        }
    });

    assert.deepEqual(result, {
        type: "stale",
        manifest: {
            fileManifestId: 7,
            entries: { a: "remote.md", b: "other.md" }
        },
        options: { clearPending: true }
    });
    assert.deepEqual(state, before);
});

test("content candidates retain enumeration order and exclude protected or unmaterialized files", () => {
    const state = createEmptyDatabase("test");
    state.actualFileManifest = {
        a: "first.md",
        unknown: "unknown.md",
        blocked: "blocked.md",
        excluded: "excluded.md",
        remoteLarge: "large.md",
        b: "second.md"
    };
    state.documents = {
        a: { observedHash: "" },
        unknown: {},
        blocked: { observedHash: "blocked" },
        excluded: { observedHash: "excluded" },
        remoteLarge: { observedHash: "large" },
        b: {
            observedHash: "second",
            base: { vaultUpdateId: 2, hash: "base" }
        }
    };
    state.excluded = { excluded: null };
    const before = structuredClone(state);

    assert.deepEqual(
        selectContentUploadCandidates(
            state,
            new Set(["blocked.md"]),
            new Set(["remoteLarge"])
        ),
        [
            { documentId: "a", path: "first.md", base: undefined },
            {
                documentId: "b",
                path: "second.md",
                base: { vaultUpdateId: 2, hash: "base" }
            }
        ]
    );
    assert.deepEqual(state, before);
});
