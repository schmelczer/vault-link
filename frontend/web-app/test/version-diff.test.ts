import assert from "node:assert/strict";
import { test } from "node:test";
import { compactDiff } from "../src/version-diff";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

test("separate edits show one line of context on either side", () => {
    const before = "A\nB\nC\nD\nE\nF\nG\nH\nI\n";
    const after = before.replace("B", "🌲").replace("H", "八");

    assert.deepEqual(compactDiff(encode(before), encode(after)).lines, [
        "@@ -1,3 +1,3 @@",
        " A",
        "-B",
        "+🌲",
        " C",
        "@@ -7,3 +7,3 @@",
        " G",
        "-H",
        "+八",
        " I"
    ]);
});

test("creation, empty files and changed line endings remain distinguishable", () => {
    assert.deepEqual(compactDiff(encode(""), encode("")).lines, []);
    assert.ok(
        compactDiff(encode(""), encode("first")).lines.includes("+first")
    );

    const { lines } = compactDiff(encode("first\r\n"), encode("first"));

    assert.ok(lines.includes("-first␍"));
    assert.ok(lines.includes("\\ No newline at end of file"));
});

test("binary comparisons drop the common prefix and suffix and show equal-size changes", () => {
    const before = Uint8Array.of(0, 255, 128, 0);
    const after = Uint8Array.of(0, 254, 129, 0);
    const diff = compactDiff(before, after);

    assert.match(diff.note, /Offset 1/u);
    assert.deepEqual(diff.lines, ["-ff 80", "+fe 81"]);
    assert.equal(compactDiff(before, before).note, "No content changes.");
});
