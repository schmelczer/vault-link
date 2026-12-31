import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SyncError } from "sync-client";
import { NodeFileSystemOperations } from "../../node/node-filesystem";

test("a save before publication retries without recording a stale replacement", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "vaultlink-text-"));
    t.after(async () => rm(root, { recursive: true, force: true }));

    const file = join(root, "title.md");
    await writeFile(file, "draft");

    let saved = false;
    const disk = new NodeFileSystemOperations(root, {
        checkpoint(label): void {
            if (!saved && label === "native:before-replace:title.md") {
                writeFileSync(file, "predraft");
                saved = true;
            }
        }
    });
    const publications: string[] = [];

    const apply = async (text: string): Promise<void> =>
        disk.writeIfUnchanged(
            "title.md",
            new TextEncoder().encode(text),
            { content: new TextEncoder().encode(text + "s") },
            undefined,
            async (id) => {
                publications.push(id);
            }
        );

    await assert.rejects(apply("draft"), SyncError.isLocalChange);

    assert.equal(await readFile(file, "utf8"), "predraft");
    assert.equal(publications.length, 0);

    await apply("predraft");

    assert.equal(await readFile(file, "utf8"), "predrafts");
    assert.equal(publications.length, 1);
});
