import assert from "node:assert/strict";
import { test } from "node:test";
import { FileKind } from "../../src/file-operations/filesystem-operations";
import { observeDiskInventory } from "../../src/sync-operations/disk-inventory";
import { hash } from "../../src/utils/hash";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

test("inventory protects ignored and oversized occupants without reading their bytes", async () => {
    const stated: string[] = [];
    const read: string[] = [];
    const inventory = await observeDiskInventory(
        {
            listFilesRecursively: async () => [
                "small.md",
                "ignored.md",
                "large.md",
                "grew.md",
                ".vault-link-sync/state"
            ],
            exists: async () => false,
            stat: async (path) => {
                stated.push(path);
                return {
                    kind: FileKind.File,
                    size: path === "large.md" ? 100 : 1
                };
            },
            read: async (path) => {
                read.push(path);
                return {
                    content: bytes(path === "grew.md" ? "growing file" : "ok")
                };
            }
        },
        [],
        {
            isIgnored: (path) => path === "ignored.md",
            isOversized: (size) => size > 5
        }
    );
    assert.deepEqual(
        [...inventory.present],
        ["small.md", "ignored.md", "large.md", "grew.md"]
    );
    assert.deepEqual(
        [...inventory.ignoredFiles],
        ["ignored.md", "large.md", "grew.md"]
    );
    assert.deepEqual(
        [...inventory.hashes],
        [["small.md", await hash(bytes("ok"))]]
    );
    assert.deepEqual(stated, ["small.md", "large.md", "grew.md"]);
    assert.deepEqual(read, ["small.md", "grew.md"]);
});

test("inventory retains a known accessible Unicode spelling", async () => {
    const known = "caf\u00e9.md";
    const reported = "cafe\u0301.md";
    const pathsRead: string[] = [];
    const inventory = await observeDiskInventory(
        {
            listFilesRecursively: async () => [reported],
            exists: async (path) => path === known,
            stat: async () => ({ kind: FileKind.File, size: 1 }),
            read: async (path) => {
                pathsRead.push(path);
                return { content: bytes("x") };
            }
        },
        [known],
        { isIgnored: () => false, isOversized: () => false }
    );
    assert.deepEqual([...inventory.present], [known]);
    assert.deepEqual(pathsRead, [known]);
});

test("a disappearing file rejects the complete observation rather than reporting a deletion", async () => {
    await assert.rejects(
        observeDiskInventory(
            {
                listFilesRecursively: async () => ["gone.md"],
                exists: async () => false,
                stat: async () => ({ kind: FileKind.File, size: 1 }),
                read: async () => undefined
            },
            [],
            { isIgnored: () => false, isOversized: () => false }
        ),
        /File changed during scan: gone.md/
    );
});
