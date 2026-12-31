import assert from "node:assert/strict";

export const decoder = new TextDecoder();

export function present<T>(value: T | undefined): T {
    assert.ok(value !== undefined, "Expected the entry to exist");
    return value;
}
