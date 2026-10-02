import assert from "node:assert/strict";
import { it } from "node:test";
import { packageVersion } from "../../src/utils/package-version";

it("supports direct source imports without webpack globals", async () => {
    assert.strictEqual(packageVersion, "development");
    const { SyncClient } = await import("../../src/sync-client");
    assert.strictEqual(typeof SyncClient.create, "function");
});
