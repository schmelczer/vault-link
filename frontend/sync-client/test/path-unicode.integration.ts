import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { getPathKey, normalizePath } from "../src/utils/path-unicode";

test("path normalization and alias keys match Rust for every Unicode scalar and selected sequences", () => {
    using directory = mkdtempDisposableSync(join(tmpdir(), "path-unicode-"));
    const cases = join(directory.path, "cases.jsonl");

    execFileSync(
        "cargo",
        ["test", "--locked", "export_path_unicode_cases", "--", "--ignored"],
        {
            cwd: resolve(__dirname, "../../../sync-server"),
            env: { ...process.env, PATH_UNICODE_CASES: cases },
            stdio: "inherit"
        }
    );

    const data = readFileSync(cases, "utf8");
    let count = 0;

    // readLines() would also split on U+2028 and U+2029 inside the JSON strings.
    for (const [line] of data.matchAll(/[^\n]+/gu)) {
        checkCase(JSON.parse(line));
        count++;
    }

    // Unicode 18.0, including decomposed forms and combining mark sequences.
    assert.equal(count, 1_142_578);
});

function checkCase([input, nfc, key]: [string, string, string]): void {
    const actualNfc = normalizePath(input);
    const actualKey = getPathKey(input);

    assert.equal(actualNfc, nfc, `normalizePath(${JSON.stringify(input)})`);
    assert.equal(actualKey, key, `getPathKey(${JSON.stringify(input)})`);
}
