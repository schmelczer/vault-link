import assert from "node:assert/strict";
import { test } from "node:test";
import {
    asSyncError,
    classifySyncError,
    rethrowUnlessStorageFull,
    SyncError
} from "../../src/errors/errors";

test("classification follows structured causes, never wording", () => {
    const full = Object.assign(new Error("opaque"), { code: "ENOSPC" });
    const wrapped = new Error("metadata commit failed", { cause: full });
    const cycle = new Error("HTTP 401");
    cycle.cause = cycle;

    const failure = classifySyncError(wrapped);

    assert.deepEqual(failure, {
        kind: "storage",
        action: "freeSpace",
        retry: "automatic"
    });
    assert.deepEqual(
        classifySyncError(new DOMException("", "QuotaExceededError")),
        failure
    );
    assert.equal(classifySyncError(cycle).kind, "unexpected");
    assert.equal(classifySyncError("Permission denied").kind, "unexpected");

    assert.doesNotThrow(() => {
        rethrowUnlessStorageFull(full);
    });
    assert.throws(() => {
        rethrowUnlessStorageFull(wrapped);
    }, wrapped);
});

test("normalizing a native timeout preserves the original exception and policy", () => {
    const timeout = new DOMException("deadline", "TimeoutError");

    const error = asSyncError(timeout);

    assert.ok(error instanceof SyncError);
    assert.equal(asSyncError(error), error);
    assert.equal(error.cause, timeout);
    assert.deepEqual(error.failure, {
        kind: "connectivity",
        action: "checkConnection",
        retry: "automatic"
    });
});

test("local changes trigger a new scan independently of server conflicts", () => {
    const local = SyncError.localChange("note.md");
    const remote = new SyncError("conflict", {
        kind: "conflict",
        action: "rescan",
        retry: "automatic",
        status: 409
    });

    assert.ok(SyncError.isLocalChange(local));
    assert.equal(SyncError.isLocalChange(remote), false);
    assert.deepEqual(local.failure, {
        kind: "conflict",
        action: "rescanLocal",
        retry: "automatic",
        path: "note.md"
    });
});

test("a wrapped sync error keeps its typed failure and original cause", () => {
    const cause = new Error("private server response");
    const error = SyncError.protocol("save failed", "manual", { cause });

    const failure = classifySyncError(new Error("wrapper", { cause: error }));

    assert.equal(error.cause, cause);
    assert.deepEqual(failure, {
        kind: "protocol",
        action: "checkServer",
        retry: "manual"
    });
    assert.doesNotMatch(JSON.stringify(failure), /private server response/u);
});
