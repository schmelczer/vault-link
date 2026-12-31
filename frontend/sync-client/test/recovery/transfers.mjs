import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { vault } from "./fixtures.mjs";

test("a large native checkpoint replays incremental uploads and renames without resending them", async (t) => {
    const files = Object.fromEntries(
        Array.from({ length: 150 }, (_, i) => [
            "note-" + i + ".md",
            "version " + i
        ])
    );
    const v = await vault(t, files);
    await v.client.start();
    const before = await v.snapshot();
    const first = before.documents.find((doc) => doc.path === "note-0.md");
    const last = before.documents.find((doc) => doc.path === "note-149.md");

    v.move(first.path, "moved.md");
    await v.put(last.documentId, last.path, "peer edit");
    await v.sync();
    await v.restart();
    await v.sync();

    assert.equal(v.writes.length, 151);
    assert.equal(await v.id("moved.md"), first.documentId);
    assert.equal(v.read(last.path), "peer edit");
    assert.equal((await v.snapshot()).headEventId, 152);
    assert.equal((await v.paths()).length, 150);
});

test("ordinary download of a peer edit", async (t) => {
    const v = await vault(t, { "x.md": "first" });
    await v.client.start();
    await v.put(await v.id("x.md"), "x.md", "second");
    await v.restart();

    assert.equal(v.read("x.md"), "second");
    assert.equal(v.writes.length, 1);
});

test("a replacement survives a failure after its bytes are published", async (t) => {
    const v = await vault(t, { "x.md": "identical" });
    await v.client.start();
    await v.put(await v.id("x.md"), null);

    const replacement = randomUUID();
    await v.put(replacement, "x.md", "identical");

    let published = false;

    v.probes.checkpoint = (label) => {
        if (label === "native:published:x.md") published = true;
    };

    const save = v.persistence.save.bind(v.persistence);

    v.persistence.save = async (data) => {
        if (published) throw Error("Injected metadata failure");

        await save(data);
    };

    await assert.rejects(v.sync(), /Injected metadata failure/);

    v.persistence.save = save;
    assert.equal(v.read("x.md"), "identical");

    await v.restart();
    await v.sync();

    assert.deepEqual(await v.paths(), ["x.md"]);
    assert.equal(await v.id("x.md"), replacement);
    assert.equal(v.read("x.md"), "identical");
});

test("a later download failure does not turn two sequential edits into a merge", async (t) => {
    const v = await vault(t, { "a.md": "Due Monday", "b.md": "old" });
    await v.client.start();

    const a = await v.id("a.md"),
        b = await v.id("b.md");

    await v.put(a, "a.md", "Due Friday");
    await v.put(b, "b.md", "new");

    v.failReadOf = b;
    await assert.rejects(v.sync(), /Injected read failure/);

    v.failReadOf = undefined;
    assert.equal(v.read("a.md"), "Due Friday");

    await v.put(a, "a.md", "Due Tuesday");
    await v.restart();

    assert.equal(v.read("a.md"), "Due Tuesday");
    assert.equal(v.writes.length, 2);
});

test("a later peer edit supersedes an accepted edit whose reply was lost", async (t) => {
    const v = await vault(t, { "a.md": "Due Monday" });
    await v.client.start();

    v.edit("a.md", "Due Friday");
    v.dropNextReply = true;
    await assert.rejects(v.sync(), /Injected lost reply/);

    await v.put(await v.id("a.md"), "a.md", "Due Tuesday");
    await v.restart();

    assert.equal(v.read("a.md"), "Due Tuesday");
    assert.equal(v.writes.length, 2);
});
