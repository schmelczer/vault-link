import assert from "node:assert";
import { test } from "node:test";
import { EMPTY_HASH } from "../../src/consts";
import { hash } from "../../src/utils/content-utils";

void test("EMPTY_HASH is the SHA-256 hash of empty content", async () => {
    assert.strictEqual(await hash(new Uint8Array()), EMPTY_HASH);
});
