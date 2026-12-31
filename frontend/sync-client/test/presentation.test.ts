import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRelativePath } from "../src/domain";
import {
    connectionMessage,
    diagnosticMessage,
    diagnosticWarningMessage,
    matchesDiagnostic,
    syncFailureMessage,
    historyMessage,
    previewGroups
} from "../src/presentation";
import { SyncStatus, SyncType } from "../src/tracing/sync-history";

test("the presentation layer chooses preview labels and order", () => {
    const path = parseRelativePath("note.md");

    const groups = previewGroups({
        unchanged: [],
        possibleConflict: [path],
        upload: [],
        download: [],
        merge: [],
        conflict: []
    });

    assert.deepEqual(groups, [
        ["Uploads", []],
        ["Downloads", []],
        ["Text merges", []],
        ["Conflicts", []],
        ["Possible conflicts", [path]],
        ["Unchanged", []]
    ]);
});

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

test("connection messages show the version or recovery guidance without transport details", () => {
    const success = connectionMessage({
        isSuccessful: true,
        serverVersion: "1.2.3",
        isWebSocketConnected: false
    });
    const failure = connectionMessage({
        isSuccessful: false,
        error: {
            kind: "authentication",
            action: "checkCredentials",
            status: 403,
            retry: "manual"
        },
        isWebSocketConnected: false
    });

    assert.match(success, /1\.2\.3/u);
    assert.match(failure, /403.*token/u);
});

test("diagnostics format typed parameters and search both labels and codes", () => {
    const row = {
        path: parseRelativePath("team/archive.bin"),
        status: "excluded",
        reason: {
            code: "sizeLimit",
            side: "server",
            sizeBytes: 2048,
            limitBytes: 1024
        }
    } as const;

    const text = diagnosticMessage(row.reason);

    assert.match(text, /Server file.*2 KiB.*1 KiB/u);
    assert.ok(matchesDiagnostic(row, "SIZE LIMIT"));
    assert.ok(matchesDiagnostic(row, "sizeLimit"));
    assert.ok(matchesDiagnostic(row, "excluded"));
    assert.equal(matchesDiagnostic(row, "local file"), false);
    assert.match(
        diagnosticMessage({ code: "interruptedOperation", operation: "move" }),
        /move/u
    );
    assert.match(
        diagnosticWarningMessage({
            code: "incompleteRecoveryEntry",
            path: "bad.json"
        }),
        /bad\.json/u
    );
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
