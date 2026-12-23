import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidVaultName } from "../../src/utils/is-valid-vault-name";

test("vault names permit spaces and Unicode but reject traversal and separators", () => {
    assert.ok(isValidVaultName("Notes 📚"));

    for (const name of [" ", " . ", "..", "a/b", "a\\b", "a\nb"]) {
        assert.equal(isValidVaultName(name), false, name);
    }
});
