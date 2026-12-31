import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDeviceId, parseRequestId, parseStateTag } from "../../src/domain";
import { DEFAULT_SETTINGS } from "../../src/persistence/settings";
import { SyncService } from "../../src/services/sync-service";
import { vaultDoc } from "../test-helpers";
import { testId } from "../values";

const id = testId("note");
const tag = parseStateTag("1:head");
const document = vaultDoc("note", "note.md", 1, "text");
const protocol = {
    failure: { kind: "protocol", action: "checkServer", retry: "automatic" }
};

test("upload status requires an explicit nullable version and a history flag", async () => {
    const requestId = parseRequestId(crypto.randomUUID());
    const read = async (
        reply: unknown
    ): ReturnType<SyncService["getUploadStatus"]> =>
        serviceFor(reply).getUploadStatus(id, requestId, tag);

    for (const reply of [
        null,
        { hasHistory: true },
        { version: null },
        { version: null, hasHistory: 0 },
        ...[-1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1].map((version) => ({
            version,
            hasHistory: true
        }))
    ]) {
        await assert.rejects(read(reply), protocol);
    }

    for (const reply of [
        { version: null, hasHistory: false },
        { version: 0, hasHistory: true },
        { version: 3, hasHistory: true }
    ]) {
        assert.deepEqual(await read(reply), reply);
    }
});

test("snapshots must report history continuity for the supplied base tag", async () => {
    const snapshot = { documents: [document], stateTag: tag, headEventId: 1 };

    assert.deepEqual(await serviceFor(snapshot).getVaultSnapshot(), snapshot);
    await assert.rejects(serviceFor(snapshot).getVaultSnapshot(tag), protocol);
    await assert.rejects(
        serviceFor(snapshot).getVaultSnapshot(undefined, tag),
        protocol
    );

    for (const historyReset of [false, true]) {
        const reply = { ...snapshot, historyReset };

        assert.deepEqual(
            await serviceFor(reply).getVaultSnapshot(undefined, tag),
            reply
        );
    }

    for (const invalid of [
        { historyReset: "false" },
        { stateTag: "" },
        { headEventId: -1 },
        { stateTag: "2:head" },
        { documents: [{ ...document, contentVersion: 2 }] },
        { documents: [{ ...document, version: 2 }] },
        { documents: [{ ...document, path: "../outside" }] },
        { documents: [{ ...document, documentId: "note" }] },
        { documents: [{ ...document, contentSize: 1.5 }] }
    ]) {
        await assert.rejects(
            serviceFor({ ...snapshot, ...invalid }).getVaultSnapshot(),
            protocol
        );
    }
});

test("updates must acknowledge the requested document or report a valid conflict", async () => {
    const metadata = {
        requestId: parseRequestId(crypto.randomUUID()),
        baseStateTag: tag,
        path: document.path,
        parentVersionId: null
    };

    for (const reply of [
        { type: "Accepted", document, stateTag: null },
        {
            type: "Accepted",
            stateTag: tag,
            document: { ...document, documentId: testId("other") }
        },
        { type: "Deleted", stateTag: tag, documentId: id, vaultUpdateId: 2 },
        { type: "Conflict" },
        { type: "Renamed", stateTag: tag }
    ]) {
        await assert.rejects(
            serviceFor(reply).putDocument(id, metadata),
            protocol
        );
    }

    const deletion = {
        ...metadata,
        path: null,
        parentVersionId: document.version
    };

    for (const reply of [
        { type: "Accepted", stateTag: tag, document },
        { type: "Deleted", stateTag: tag, documentId: id, vaultUpdateId: 2 },
        {
            type: "Deleted",
            stateTag: tag,
            documentId: testId("other"),
            vaultUpdateId: 2
        }
    ]) {
        await assert.rejects(
            serviceFor(reply).putDocument(id, deletion),
            protocol
        );
    }
});

test("an upload acknowledgement must identify the submitted path, bytes and event", async () => {
    const metadata = {
        requestId: parseRequestId(crypto.randomUUID()),
        baseStateTag: parseStateTag("0:empty"),
        path: document.path,
        parentVersionId: null
    };
    const file = {
        content: new TextEncoder().encode("text"),
        hash: document.contentHash
    };
    const accepted = { type: "Accepted", stateTag: tag, document };

    const reply = await serviceFor(accepted).putDocument(id, metadata, file);

    assert.deepEqual(reply, accepted);

    for (const change of [
        { stateTag: "2:head" },
        { document: { ...document, path: "wrong.md" } },
        { document: { ...document, contentVersion: 0 } },
        { document: { ...document, contentSize: file.content.length + 1 } },
        { document: { ...document, contentHash: "0".repeat(64) } }
    ]) {
        await assert.rejects(
            serviceFor({ ...accepted, ...change }).putDocument(
                id,
                metadata,
                file
            ),
            protocol
        );
    }
});

test("history and trash validate individual records and pagination fields", async () => {
    const version = { ...document, vaultUpdateId: 1, stateTag: tag };
    const deleted = {
        ...document,
        deletedDate: document.updatedDate,
        deletedVersion: 2,
        stateTag: "2:deleted"
    };
    const page = {
        documents: [],
        nextBefore: null,
        totalBytes: 0,
        totalCount: 0,
        retentionDays: 30
    };

    for (const row of [
        null,
        { ...version, documentId: testId("other") },
        { ...version, stateTag: "2:head" },
        { ...version, updatedDate: "invalid" }
    ]) {
        await assert.rejects(
            serviceFor([row]).getDocumentHistory(id, 20),
            protocol
        );
    }

    for (const invalid of [
        { nextBefore: undefined },
        { totalBytes: -1 },
        { documents: [{ ...deleted, stateTag: tag }] },
        { documents: [{ ...deleted, contentVersion: 3 }] },
        { documents: [document] }
    ]) {
        await assert.rejects(
            serviceFor({ ...page, ...invalid }).getTrash(),
            protocol
        );
    }
});

function serviceFor(reply: unknown): SyncService {
    const service = new SyncService(
        parseDeviceId("device"),
        () => ({
            ...DEFAULT_SETTINGS,
            remoteUri: "http://test",
            vaultName: "test"
        }),
        async () => Response.json(reply)
    );
    service.session = new AbortController().signal;

    return service;
}
