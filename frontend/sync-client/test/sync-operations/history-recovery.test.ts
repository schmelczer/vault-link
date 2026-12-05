import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createEmptyDatabase,
    type DocumentState
} from "../../src/persistence/database";
import { SyncEventType } from "../../src/services/protocol-types";
import {
    recoverHistoryState,
    type HistoryRecoveryObservation
} from "../../src/sync-operations/history-recovery";

interface RecoveryCase {
    name: string;
    published: boolean;
    document?: DocumentState;
    observation: HistoryRecoveryObservation;
    expectedId?: string;
    expectedDocument?: DocumentState;
    excluded?: string | null;
}

const cases: RecoveryCase[] = [
    {
        name: "published clean content keeps its identity and a hash-only base",
        published: true,
        document: {
            observedHash: "old observation",
            base: { vaultUpdateId: 7, hash: "base" }
        },
        observation: { type: "present", hash: "base" },
        expectedId: "a",
        expectedDocument: {
            observedHash: "base",
            base: { vaultUpdateId: null, hash: "base" }
        }
    },
    {
        name: "published edited content becomes an independent local document",
        published: true,
        document: {
            observedHash: "old observation",
            base: { vaultUpdateId: 7, hash: "base" },
            remote: { vaultUpdateId: 8, contentSize: 4 }
        },
        observation: { type: "present", hash: "edit" },
        expectedId: "new-a",
        expectedDocument: { observedHash: "edit", base: undefined }
    },
    {
        name: "accepted but unpublished content remains local work even when unchanged",
        published: false,
        document: {
            observedHash: "base",
            base: { vaultUpdateId: 7, hash: "base" }
        },
        observation: { type: "present", hash: "base" },
        expectedId: "new-a",
        expectedDocument: { observedHash: "base", base: undefined }
    },
    {
        name: "a never-uploaded local document retains its chosen identity",
        published: false,
        document: { observedHash: "old observation" },
        observation: { type: "present", hash: "new observation" },
        expectedId: "a",
        expectedDocument: { observedHash: "new observation", base: undefined }
    },
    {
        name: "a protected published document defers classification with its original base hash",
        published: true,
        document: {
            observedHash: "possibly edited",
            base: { vaultUpdateId: 7, hash: "base" }
        },
        observation: { type: "protected" },
        expectedId: "a",
        expectedDocument: {
            observedHash: "possibly edited",
            base: { vaultUpdateId: null, hash: "base" }
        },
        excluded: "server.md"
    },
    {
        name: "a protected unpublished acknowledgement receives a new local identity",
        published: false,
        document: {
            observedHash: "base",
            base: { vaultUpdateId: 7, hash: "base" }
        },
        observation: { type: "protected" },
        expectedId: "new-a",
        expectedDocument: { observedHash: "base", base: undefined },
        excluded: null
    },
    {
        name: "a protected file without document metadata remains present and unscanned",
        published: false,
        observation: { type: "protected" },
        expectedId: "a",
        expectedDocument: { observedHash: "", base: undefined },
        excluded: null
    },
    {
        name: "a missing file is absent even if its old metadata was published",
        published: true,
        document: {
            observedHash: "base",
            base: { vaultUpdateId: 7, hash: "base" }
        },
        observation: { type: "missing" }
    },
    {
        name: "an edit to a hash-only recovered base receives a new identity",
        published: true,
        document: {
            observedHash: "base",
            base: { vaultUpdateId: null, hash: "base" }
        },
        observation: { type: "present", hash: "later edit" },
        expectedId: "new-a",
        expectedDocument: { observedHash: "later edit", base: undefined }
    }
];

for (const entry of cases) {
    test(entry.name, () => {
        const previous = createEmptyDatabase("test-vault");
        previous.lastSeenUpdateId = 8;
        previous.lastAppliedLocalChangeId = "last-local-event";
        previous.actualFileManifest.a = "local.md";
        previous.documents.detached = {
            base: { vaultUpdateId: 5, hash: "detached" }
        };
        previous.excluded = { a: "obsolete-base.md" };
        previous.pending = {
            type: SyncEventType.FileManifest,
            rejection: "old rejection",
            request: {
                requestId: "old",
                parentFileManifestId: 8,
                entries: { a: "local.md" }
            }
        };
        if (entry.document) {
            previous.documents.a = structuredClone(entry.document);
        }

        if (entry.published) {
            previous.parentFileManifest = {
                fileManifestId: 8,
                entries: { a: "server.md" }
            };
        }

        const before = structuredClone(previous);
        const observations = { a: entry.observation };
        const observationsBefore = structuredClone(observations);
        let ids = 0;
        const next = recoverHistoryState(previous, observations, () => {
            ids++;
            return "new-a";
        });
        assert.equal(ids, entry.expectedId === "new-a" ? 1 : 0);
        assert.equal(next.vaultKey, previous.vaultKey);
        assert.equal(next.lastAppliedLocalChangeId, "last-local-event");
        assert.equal(next.lastSeenUpdateId, undefined);
        assert.equal(next.pending, undefined);
        assert.deepEqual(next.parentFileManifest, {
            fileManifestId: 0,
            entries: {}
        });
        assert.deepEqual(
            next.actualFileManifest,
            entry.expectedId !== undefined
                ? { [entry.expectedId]: "local.md" }
                : {}
        );
        assert.deepEqual(
            next.documents,
            entry.expectedId !== undefined
                ? { [entry.expectedId]: entry.expectedDocument }
                : {}
        );
        assert.deepEqual(
            next.excluded,
            entry.excluded === undefined
                ? undefined
                : { [entry.expectedId ?? ""]: entry.excluded }
        );
        assert.deepEqual(previous, before);
        assert.deepEqual(observations, observationsBefore);
    });
}

test("an absent observation cannot silently discard a tracked identity", () => {
    const previous = createEmptyDatabase("test");
    previous.actualFileManifest.a = "a.md";
    assert.throws(
        () => recoverHistoryState(previous, {}, () => "new"),
        /Missing history recovery observation/u
    );
});
