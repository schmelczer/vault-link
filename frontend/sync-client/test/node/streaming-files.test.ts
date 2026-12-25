import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { LocalChangesDuringReconciliation } from "sync-client";
import { MERGE_LIMIT } from "../../src/consts";
import { StreamingFiles } from "../../node/streaming-files";

async function vault(t: TestContext): Promise<StreamingFiles> {
    const root = await mkdtemp(join(tmpdir(), "vaultlink-stream-"));
    t.after(async () => rm(root, { recursive: true, force: true }));

    return new StreamingFiles(root);
}

test("uploads use bounded chunks and reject a replaced source", async (t) => {
    const fs = await vault(t);
    const content = Buffer.alloc(3 * 65536 + 1, 0xac);

    await fs.write("x", { content });
    await assert.rejects(fs.read("x"), LocalChangesDuringReconciliation);

    const source = await fs.streams.inspect("x");
    assert.ok(source);

    const sizes: number[] = [];
    const hash = createHash("sha256");

    await source.pump(async (chunk) => {
        sizes.push(chunk.length);
        hash.update(chunk);
    });

    assert.deepEqual(sizes, [65536, 65536, 65536, 1]);
    assert.equal(
        source.hash,
        createHash("sha256").update(content).digest("hex")
    );
    assert.equal(hash.digest("hex"), source.hash);

    await fs.write("x", { content: new Uint8Array([1]) });

    await assert.rejects(
        source.pump(async () => undefined),
        LocalChangesDuringReconciliation
    );
    await assert.rejects(
        fs.streams.delete("x", source.hash),
        LocalChangesDuringReconciliation
    );
    assert.deepEqual((await fs.read("x"))?.content, Buffer.from([1]));
});

test("truncated, oversized and interrupted downloads leave no file", async (t) => {
    const fs = await vault(t);

    for (const length of [1, 3]) {
        await assert.rejects(
            fs.streams.stage(async (consume) => {
                consume(new Uint8Array(length));
            }, 2),
            /download/i
        );
    }

    await assert.rejects(
        fs.streams.stage(async (consume) => {
            consume(new Uint8Array(1));
            throw Error("connection lost");
        }, 2),
        /connection lost/
    );

    assert.deepEqual((await fs.listFilesRecursively()).files, []);
});

test("publication checks for edits and preserves the new local file", async (t) => {
    const fs = await vault(t);
    await fs.write("note.md", { content: Buffer.alloc(MERGE_LIMIT) });

    const original = await fs.streams.inspect("note.md");
    assert.ok(original);

    const staged = await fs.streams.stage(
        async (consume) => {
            consume(Buffer.alloc(MERGE_LIMIT + 1));
        },
        MERGE_LIMIT + 1,
        "note.md"
    );

    try {
        await fs.write("note.md", { content: Buffer.from("saved") });

        await assert.rejects(
            staged.publish("note.md", original.hash),
            LocalChangesDuringReconciliation
        );
        await assert.rejects(
            staged.publish("note.md", undefined),
            LocalChangesDuringReconciliation
        );
        assert.deepEqual(
            (await fs.read("note.md"))?.content,
            Buffer.from("saved")
        );
    } finally {
        staged.dispose();
    }

    const { files } = await fs.listFilesRecursively();

    assert.deepEqual(
        files.map((file) => file.path),
        ["note.md"]
    );
});
