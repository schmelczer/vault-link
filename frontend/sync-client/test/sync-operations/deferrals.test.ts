import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRelativePath } from "../../src/domain";
import { SyncError } from "../../src/errors/errors";
import { Deferrals } from "../../src/sync-operations/deferrals";
import { testId } from "../values";

const path = parseRelativePath("note.md");
const full = new DOMException("Full", "QuotaExceededError");

test("a dependency cannot hide the cause of a failed move", () => {
    const deferred = new Deferrals();
    const id = testId("file");

    deferred.storage(id, path, full);
    deferred.protect([id]);
    deferred.dependent(id);
    deferred.dependent(testId("waiting"));

    assert.throws(
        () => {
            deferred.finish();
        },
        {
            failure: {
                kind: "storage",
                path,
                action: "freeSpace",
                retry: "automatic",
                deferred: 2
            }
        }
    );
});

test("a deferred download takes retry priority over a rejected upload", () => {
    const deferred = new Deferrals();
    const rejected = new SyncError("Too large", {
        kind: "storage",
        action: "reduceFileSize",
        path,
        status: 413,
        retry: "nextSync"
    });

    deferred.reject(testId("upload"), rejected);
    deferred.storage(testId("download"), path, full);

    assert.throws(
        () => {
            deferred.finish();
        },
        {
            failure: {
                kind: "storage",
                path,
                action: "freeSpace",
                retry: "automatic",
                deferred: 1
            }
        }
    );
});

test("a metadata error aborts the pass even when caused by a full disk", () => {
    const deferred = new Deferrals();
    const failure = new Error("Checkpoint failed", { cause: full });

    assert.throws(() => {
        deferred.storage(testId("note"), path, failure);
    }, failure);
    assert.equal(deferred.reasons.size, 0);
});
