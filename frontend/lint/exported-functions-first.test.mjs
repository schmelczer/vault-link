import assert from "node:assert/strict";
import test from "node:test";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import svelte from "svelte-eslint-parser";
import rule from "./exported-functions-first.mjs";

test("reports declarations and function variables exported directly or by name", () => {
    const code = [
        "const helper = function () {};",
        "export function one() {}",
        "const two = (() => 2) satisfies () => number;",
        "export { two as alias };",
        "export default () => 3;"
    ].join("\n");

    const messages = lint(code);

    assert.deepEqual(
        messages.map((message) => message.line),
        [2, 3, 5]
    );
    assert(messages.every((message) => message.messageId === "order"));
});

test("resolves separate default exports and ignores nested helpers, types and re-exports", () => {
    const code = [
        "function first() { function nested() {} }",
        "export default first;",
        "export const second = () => first();",
        "function helper() {}",
        "export type Result = number;",
        'export { helper as other } from "./elsewhere";'
    ].join("\n");

    assert.deepEqual(lint(code), []);
});

test("checks CommonJS assignments and functions in export lists", () => {
    const code = [
        "const helper = () => {};",
        "function api() {}",
        "module.exports = { api };",
        "exports.second = async () => {};"
    ].join("\n");

    const messages = lint(code);

    assert.deepEqual(
        messages.map((message) => message.line),
        [2, 4]
    );
});

test("checks Svelte scripts independently", () => {
    const messages = lint(
        "<script module>function helper() {} export function api() {}</script>",
        svelte
    );

    assert.equal(messages[0]?.messageId, "order");
});

function lint(code, parser = tseslint.parser) {
    return new Linter().verify(code, {
        languageOptions: { parser },
        plugins: { local: { rules: { order: rule } } },
        rules: { "local/order": "error" }
    });
}
