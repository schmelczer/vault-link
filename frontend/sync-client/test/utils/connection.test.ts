import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidVaultName, parseServerUrl } from "../../src/utils/connection";

test("server URLs allow path prefixes and reject credentials or extra URL components", () => {
    assert.equal(
        parseServerUrl("https://Host.test/prefix/")?.pathname,
        "/prefix/"
    );
    assert.equal(parseServerUrl("http://[::1]:3000")?.hostname, "[::1]");

    for (const url of [
        "file:///bad",
        "http:///host",
        "https://u:p@host",
        "https://host?foo",
        "http://host#",
        "https://host\\path",
        "https://a\nb",
        "https://host:bad"
    ]) {
        assert.equal(parseServerUrl(url), undefined, url);
    }
});

test("vault names permit spaces and Unicode but reject traversal and separators", () => {
    assert.ok(isValidVaultName("Notes 📚"));

    for (const name of [" ", " . ", "..", "a/b", "a\\b", "a\nb"]) {
        assert.equal(isValidVaultName(name), false, name);
    }
});
