import assert from "node:assert/strict";
import { test } from "node:test";
import {
    parseContentHash,
    parseDocumentId,
    parseRelativePath,
    parseStateTag,
    parseVaultUpdateId,
    type ContentHash,
    type DocumentId,
    type RelativePath,
    type StateTag,
    type VaultUpdateId
} from "../src/domain";
import type { SyncJournal } from "../src/persistence/journal";
import type { RemoteDocMeta } from "../src/persistence/state";
import type { SyncService } from "../src/services/sync-service";
import type { ClientCursors } from "../src/services/types/ClientCursors";
import type { RemoteClientCursors } from "../src/sync-operations/cursor-tracker";
import { indexSnapshot } from "../src/sync-operations/manifest";
import type { SyncClient } from "../src/sync-client";
import type { FileSnapshot } from "../src/utils/content-utils";
import { vaultDoc } from "./test-helpers";

type NotAssignable<A, B> = A extends B ? false : true;

test("domain values are distinct in the client API and serialize as primitives", () => {
    const id = parseDocumentId(crypto.randomUUID());
    const path = parseRelativePath("Notes/note.md");
    const hash = parseContentHash("ab".repeat(32));
    const event = parseVaultUpdateId(4);
    const tag = parseStateTag("4:head");

    const checks: [
        NotAssignable<string, DocumentId>,
        NotAssignable<number, VaultUpdateId>,
        NotAssignable<ContentHash, StateTag>,
        NotAssignable<DocumentId, RelativePath>,
        NotAssignable<
            StateTag,
            Parameters<SyncClient["getDocumentHistory"]>[0]
        >,
        NotAssignable<
            DocumentId,
            Parameters<SyncClient["getDocumentSyncingStatus"]>[0]
        >
    ] = [true, true, true, true, true, true];

    assert.ok(checks.every(Boolean));
    assert.equal(
        JSON.stringify([id, path, hash, event, tag]),
        JSON.stringify([
            String(id),
            "Notes/note.md",
            "ab".repeat(32),
            4,
            "4:head"
        ])
    );
});

test("uploads require a digest and remote selections require document staleness", () => {
    type Upload = Parameters<SyncService["putDocument"]>[2];

    const checks: [
        NotAssignable<string, Parameters<SyncJournal["setDoc"]>[0]>,
        NotAssignable<string, RemoteDocMeta["path"]>,
        NotAssignable<number, RemoteDocMeta["contentVersion"]>,
        NotAssignable<string, RemoteDocMeta["contentHash"]>,
        NotAssignable<Uint8Array, Upload>,
        NotAssignable<FileSnapshot, Upload>,
        NotAssignable<ClientCursors, RemoteClientCursors>
    ] = [true, true, true, true, true, true, true];

    assert.ok(checks.every(Boolean));
});

test("untrusted checkpoint fields are checked before entering a sync plan", () => {
    const doc = vaultDoc("d", "note.md", 2, "hello");
    const snapshot = {
        headEventId: parseVaultUpdateId(2),
        stateTag: parseStateTag("2:head"),
        documents: [doc]
    };

    assert.throws(
        () => indexSnapshot({ ...snapshot, documents: [doc, doc] }),
        /Duplicate document ID/u
    );
    assert.throws(() => parseContentHash("bad"), /content hash/u);
    Reflect.deleteProperty(doc, "contentHash");

    assert.throws(() => indexSnapshot(snapshot), /content hash/u);
    assert.throws(() => parseDocumentId("__proto__"), /document ID/u);
    assert.throws(() => parseRelativePath("../note.md"), /relative path/u);
    assert.throws(
        () => parseVaultUpdateId(Number.MAX_SAFE_INTEGER + 1),
        /update ID/u
    );
    assert.throws(() => parseStateTag("4:"), /state tag/u);
});

test("document IDs use lowercase hyphenated UUIDs on every transport", () => {
    const id = "ab123456-7890-1234-5678-0123456789ab";

    assert.equal(parseDocumentId(id), id);
    assert.equal(
        parseDocumentId("00000000-0000-0000-0000-000000000000"),
        "00000000-0000-0000-0000-000000000000"
    );

    for (const invalid of [
        "note",
        id.toUpperCase(),
        id.replaceAll("-", ""),
        "{" + id + "}",
        "urn:uuid:" + id
    ]) {
        assert.throws(() => parseDocumentId(invalid), /document ID/u);
    }
});
