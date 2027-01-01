import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRelativePath } from "../../src/domain";
import {
    createEmptySyncState,
    type DocState
} from "../../src/persistence/state";
import {
    chooseContent,
    pendingUpload,
    resolvePath
} from "../../src/sync-operations/document-policy";
import { vaultDoc } from "../test-helpers";
import { testHash } from "../values";

const original = vaultDoc("note", "draft.md", 1, "Monday");
const edited = vaultDoc("note", "draft.md", 2, "Friday");
const renamed = vaultDoc("note", "plan.md", 2, "Monday", 1);
const deleted = {
    kind: "absent" as const,
    basePath: original.path,
    baseVersion: original.version,
    baseContent: {
        version: original.contentVersion,
        hash: original.contentHash
    }
};
const clean = {
    ...deleted,
    kind: "present" as const,
    path: original.path,
    observedHash: original.contentHash
};
const localEdit = { ...clean, observedHash: testHash("Tuesday") };
const localMove = { ...clean, path: parseRelativePath("local.md") };
const localCreate = {
    kind: "present" as const,
    path: localMove.path,
    observedHash: localEdit.observedHash
};

test("resolve each document before allocating names across the folder", () => {
    const cases = [
        [localCreate, undefined, { kind: "keep", path: localMove.path }],
        [undefined, original, { kind: "keep", path: original.path }],
        [clean, undefined, { kind: "remove" }],
        [deleted, undefined, { kind: "remove" }],
        [deleted, original, { kind: "remove" }],
        [deleted, edited, { kind: "keep", path: edited.path }],
        [deleted, renamed, { kind: "keep", path: renamed.path }],
        [localEdit, undefined, { kind: "fork" }],
        [localMove, undefined, { kind: "fork" }],
        [localEdit, renamed, { kind: "keep", path: renamed.path }],
        [localMove, edited, { kind: "keep", path: localMove.path }],
        [localMove, renamed, { kind: "keep", path: renamed.path }]
    ] as const;

    for (const [local, remote, expected] of cases) {
        const decision = resolvePath(local, remote);

        assert.deepEqual(decision, expected);
    }
});

test("the last shared version determines which edits to keep", () => {
    const local = localEdit.observedHash;
    const remote = edited.contentHash;

    assert.equal(chooseContent(local, remote, local), "replace");
    assert.equal(chooseContent(local, remote, remote), "keep");
    assert.equal(
        chooseContent(local, remote, original.contentHash),
        "conflict"
    );
    assert.equal(chooseContent(local, remote, undefined), "conflict");
    assert.equal(chooseContent(undefined, remote, remote), "replace");
    assert.equal(chooseContent(remote, remote, original.contentHash), "keep");
});

test("only differences left after applying the snapshot are uploaded", () => {
    const state = createEmptySyncState("vault");
    const id = original.documentId;
    state.remoteDocs[id] = original;

    function upload(doc: DocState): string | undefined {
        state.docs[id] = doc;

        return pendingUpload(state, id)?.kind;
    }

    assert.equal(upload(clean), undefined);
    assert.equal(upload(localEdit), "write");
    assert.equal(upload(localMove), "rename");
    assert.equal(upload(deleted), "delete");
    assert.equal(upload({ ...localEdit, path: localMove.path }), "write");
    assert.equal(
        upload({ ...deleted, kind: "reserved", path: original.path }),
        undefined
    );
});
