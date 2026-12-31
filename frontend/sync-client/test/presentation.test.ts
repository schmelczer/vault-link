import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRelativePath } from "../src/domain";
import { syncFailureMessage, historyMessage } from "../src/presentation";
import { SyncStatus, SyncType } from "../src/tracing/sync-history";

test("the same file operation can describe local and remote activity", () => {
    const entry = {
        details: {
            type: SyncType.DELETE,
            relativePath: parseRelativePath("note.md")
        },
        timestamp: new Date()
    } as const;

    const local = historyMessage({
        ...entry,
        status: SyncStatus.SUCCESS,
        origin: "local"
    });
    const remote = historyMessage({
        ...entry,
        status: SyncStatus.SUCCESS,
        origin: "remote"
    });
    const failure = historyMessage({
        ...entry,
        status: SyncStatus.ERROR,
        error: {
            kind: "storage",
            action: "checkPermissions",
            retry: "automatic"
        }
    });

    assert.equal(local, "Document deleted");
    assert.equal(remote, "Remote change applied");
    assert.match(failure, /permissions/u);
});

test("recovery guidance includes the path, count and version details when available", () => {
    const storage = syncFailureMessage({
        kind: "storage",
        action: "freeSpace",
        retry: "automatic",
        path: "image.png",
        deferred: 3
    });
    const serverStorage = syncFailureMessage({
        kind: "storage",
        action: "freeServerSpace",
        retry: "automatic",
        status: 507
    });
    const protocol = syncFailureMessage({
        kind: "protocol",
        action: "matchVersions",
        retry: "manual",
        versions: { client: 8, server: 9 }
    });

    assert.match(storage, /image\.png.*Free space.*3 files/u);
    assert.match(serverStorage, /507.*server operator/u);
    assert.match(protocol, /client v8, server v9/u);
});
