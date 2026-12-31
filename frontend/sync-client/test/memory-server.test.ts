import {
    parseDeviceId,
    parseRequestId,
    parseDocumentId,
    parseStateTag,
    type VaultUpdateId,
    parseRelativePath
} from "../src/domain";
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveSettings } from "../src/persistence/settings";
import { createEmptySyncState } from "../src/persistence/state";
import { SyncService } from "../src/services/sync-service";
import { memoryServer } from "./memory-server";
import { toHashedSnapshot } from "../src/utils/content-utils";
import { bytes } from "./test-helpers";

test("upload status only reports content writes through the requested checkpoint", async () => {
    const service = new SyncService(
        parseDeviceId("device"),
        () => resolveSettings({ remoteUri: "http://test" }),
        memoryServer(createEmptySyncState("test"), {
            getVaultSnapshot: async () => ({
                headEventId: 4,
                stateTag: "4:restored",
                historyReset: true,
                documents: []
            })
        })
    );
    service.session = new AbortController().signal;
    const id = parseDocumentId(crypto.randomUUID());
    const create = parseRequestId(crypto.randomUUID());
    const edit = parseRequestId(crypto.randomUUID());
    const rename = parseRequestId(crypto.randomUUID());
    const remove = parseRequestId(crypto.randomUUID());

    let parentVersionId: VaultUpdateId | null = null;
    let baseStateTag = parseStateTag("0:empty");

    for (const [requestId, path, content] of [
        [create, "a", bytes("a")],
        [edit, "a", bytes("")],
        [rename, "b", undefined],
        [remove, null, undefined]
    ] as const) {
        const reply = await service.putDocument(
            id,
            {
                requestId,
                path: path === null ? null : parseRelativePath(path),
                parentVersionId,
                baseStateTag
            },
            content && (await toHashedSnapshot({ content }))
        );

        assert.ok(reply.type !== "Conflict");

        baseStateTag = reply.stateTag;
        parentVersionId =
            reply.type === "Deleted" ? null : reply.document.version;
    }

    assert.deepEqual(
        await service.getUploadStatus(id, create, parseStateTag("0:empty")),
        {
            version: null,
            hasHistory: false
        }
    );
    assert.deepEqual(
        await service.getUploadStatus(id, edit, parseStateTag("1:h")),
        {
            version: null,
            hasHistory: true
        }
    );
    assert.deepEqual(await service.getUploadStatus(id, edit, baseStateTag), {
        version: 2,
        hasHistory: true
    });

    for (const request of [rename, remove]) {
        assert.deepEqual(
            await service.getUploadStatus(id, request, baseStateTag),
            {
                version: null,
                hasHistory: true
            }
        );
    }

    await assert.rejects(
        service.getUploadStatus(id, edit, parseStateTag("2:wrong")),
        /HTTP 409/u
    );

    await service.getVaultSnapshot();

    await assert.rejects(
        service.getUploadStatus(id, edit, baseStateTag),
        /HTTP 409/u
    );
    assert.deepEqual(
        await service.getUploadStatus(id, edit, parseStateTag("4:restored")),
        {
            version: null,
            hasHistory: false
        }
    );
});
