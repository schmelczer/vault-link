import assert from "node:assert/strict";
import { it } from "node:test";

it("supports direct source imports without webpack globals", async () => {
    const { SyncClient } = await import("../../src/sync-client");
    assert.strictEqual(typeof SyncClient.create, "function");
});
