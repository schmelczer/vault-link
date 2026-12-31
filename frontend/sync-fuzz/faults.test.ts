import assert from "node:assert/strict";
import { test } from "node:test";
import { createFaults } from "./faults.ts";
import type { WorkerReply } from "./types.ts";

test("a deferred rule pauses only its selected occurrence and records delivery", async () => {
    const messages: WorkerReply[] = [];
    const faults = createFaults((reply) => messages.push(reply));
    const label = "before fs read note.md";
    faults.arm("gate", "before fs read *.md", "defer", 2, true);

    assert.equal(faults.point(label), undefined);

    const pending = faults.point(label, () => "seen");

    assert(pending instanceof Promise);
    assert.deepEqual(messages, [{ hit: "gate", label, observed: "seen" }]);
    assert.equal(faults.matches(label), false);

    faults.release("gate");
    await pending;

    assert.equal(faults.counts.get(label), 2);
    assert.throws(() => faults.release("gate"));
});

test("a failure before a filesystem operation leaves it untouched", async () => {
    const faults = createFaults(() => {});
    const writes: string[] = [];
    const disk = faults.instrument(
        { write: async (path: string) => writes.push(path) },
        "fs"
    );
    faults.arm("full", "before fs write *", { error: "ENOSPC" }, 1);

    await assert.rejects(disk.write("file"), { code: "ENOSPC" });

    assert.deepEqual(writes, []);
    assert.equal(faults.counts.has("after fs write file"), false);
});
