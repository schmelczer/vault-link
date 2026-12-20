import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint, Linter, RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import rule from "./exported-functions-first.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({
    languageOptions: { parser: tseslint.parser }
});

tester.run("exported-functions-first", rule, {
    valid: [
        "export function api() { return helper(); } function helper() {}",
        "export const api = () => helper(); const helper = () => 1;",
        "export default function () {} function helper() {}",
        "export default () => helper(); const helper = function () {};",
        "function api() {} function helper() {} export { api as renamed };",
        "const api = () => 1; function helper() {} export { api };",
        "function api() {} function helper() {} export default api;",
        "function firstHelper() {} const secondHelper = () => 1;",
        "const data = 1; interface Options {} export function api() {}",
        "export function api() { function nested() {} return nested(); } export function other() {}",
        "export class Client { method() {} } export function api() {}",
        "export function api(value: string): string; export function api(value: string) { return helper(value); } function helper(value: string) { return value; }"
    ],
    invalid: [
        {
            code: "function helper() {} export function api() {}",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "async function helper() {} export async function api() {}",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "function* helper() {} export function* api() {}",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "const helper = () => 1; export function api() {}",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "const helper = function () {}; export const api = () => 1;",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "function helper() {} export default function () {}",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "function helper() {} export default () => 1;",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "function helper() {} function api() {} export { api as renamed };",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "function helper() {} const api = () => 1; export default api;",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "const helper = (() => 1) satisfies () => number; export function api() {}",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "const helper = (() => 1) as () => number; export function api() {}",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "function helper() {} export { helper } from './other'; export function api() {}",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "function helper() {} export type { helper }; export function api() {}",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "const helper = () => 1, api = () => 2; export { api };",
            errors: [{ messageId: "exportedFirst" }]
        },
        {
            code: "export function first() {} function helper() {} export function second() {} export function third() {}",
            errors: [
                { messageId: "exportedFirst" },
                { messageId: "exportedFirst" }
            ]
        }
    ]
});

const eslint = new ESLint({
    cwd: fileURLToPath(new URL("../", import.meta.url))
});

test("function ordering is enabled only for handwritten sync-client files", async () => {
    const client = await eslint.calculateConfigForFile(
        "sync-client/src/utils/portable-path.ts"
    );

    assert.equal(client.rules["local/exported-functions-first"][0], 2);

    const cli = await eslint.calculateConfigForFile(
        "local-client-cli/src/cli.ts"
    );

    assert.equal(cli.rules["local/exported-functions-first"], undefined);
    assert.deepEqual(cli.rules["@typescript-eslint/no-use-before-define"], [2]);
    assert.equal(
        await eslint.isPathIgnored(
            "sync-client/src/services/types/VaultSnapshot.ts"
        ),
        true
    );
});

test("later helpers are allowed while early variable initialization is rejected", async () => {
    const client = await eslint.calculateConfigForFile(
        "sync-client/src/utils/portable-path.ts"
    );

    const config = {
        languageOptions: { parser: tseslint.parser },
        plugins: {
            "@typescript-eslint": tseslint.plugin,
            local: client.plugins.local
        },
        rules: {
            "local/exported-functions-first":
                client.rules["local/exported-functions-first"],
            "@typescript-eslint/no-use-before-define":
                client.rules["@typescript-eslint/no-use-before-define"]
        }
    };
    const linter = new Linter();

    assert.deepEqual(
        linter.verify(
            "export function api() { return helper() + arrow(); } function helper() { return 1; } const arrow = () => 2;",
            config
        ),
        []
    );

    const errors = linter.verify(
        "const value = helper(); const helper = () => 1;",
        config
    );

    assert.equal(errors.length, 1);
    assert.equal(errors[0].ruleId, "@typescript-eslint/no-use-before-define");
});
