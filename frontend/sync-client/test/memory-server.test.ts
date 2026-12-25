import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveSettings } from "../src/persistence/settings";
import { createEmptySyncState } from "../src/persistence/state";
import { SyncService } from "../src/services/sync-service";
import { memoryServer } from "./memory-server";
import { bytes } from "./test-helpers";

test("upload status only reports content writes through the requested checkpoint", async () => {
    const service = new SyncService(
        "device",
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
    const id = crypto.randomUUID();
    const create = crypto.randomUUID();
    const edit = crypto.randomUUID();
    const rename = crypto.randomUUID();
    const remove = crypto.randomUUID();

    let parentVersionId: number | null = null;
    let baseStateTag = "0:empty";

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
                path,
                parentVersionId,
                baseStateTag
            },
            content
        );

        assert.ok(reply.type !== "Conflict");

        baseStateTag = reply.stateTag;
        parentVersionId =
            reply.type === "Deleted" ? null : reply.document.version;
    }

    assert.deepEqual(await service.getUploadStatus(id, create, "0:empty"), {
        version: null,
        hasHistory: false
    });
    assert.deepEqual(await service.getUploadStatus(id, edit, "1:h"), {
        version: null,
        hasHistory: true
    });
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
        service.getUploadStatus(id, edit, "2:wrong"),
        /HTTP 409/u
    );

    await service.getVaultSnapshot();

    await assert.rejects(
        service.getUploadStatus(id, edit, baseStateTag),
        /HTTP 409/u
    );
    assert.deepEqual(await service.getUploadStatus(id, edit, "4:restored"), {
        version: null,
        hasHistory: false
    });
});
