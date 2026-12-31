import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { vault } from "./fixtures.mjs";

for (const edit of [false, true]) {
    test(
        "a peer deletes an unacknowledged creation " +
            (edit ? "with a newer local edit" : "with unchanged local bytes"),
        async (t) => {
            const v = await vault(t);
            await v.client.start();

            v.edit("new.md", "first");
            v.dropNextReply = true;
            await assert.rejects(v.sync(), /Injected lost reply/);

            const deleted = await v.id("new.md");
            await v.put(deleted, null);

            if (edit) v.edit("new.md", "second");

            await v.restart();
            await v.sync();

            const { sync } = await v.persistence.load();
            const remote = await v.snapshot();

            assert.deepEqual(
                Object.keys(sync.remoteDocs),
                remote.documents.map((d) => d.documentId)
            );

            if (edit) {
                assert.notEqual(await v.id("new.md"), deleted);
                assert.equal(v.read("new.md"), "second");
            } else {
                assert.deepEqual(await v.paths(), []);
                assert.equal(await v.fs.read("new.md"), undefined);
            }
        }
    );
}

for (const extra of [true, false]) {
    test(
        extra
            ? "a move waiting on a cycle does not get parked repeatedly"
            : "a lost parking reply keeps both final destinations",
        async (t) => {
            const v = await vault(
                t,
                extra ? { 0: "zero", a: "A", b: "B" } : { a: "A", b: "B" }
            );

            await v.client.start();
            v.writes.length = 0;

            v.move("a", "temp");
            v.mkdir("a");
            v.move("b", "a/one");
            v.mkdir("b");
            v.move("temp", "b/two");

            if (extra) {
                v.move("0", "b/three");
                await v.sync();
            } else {
                v.dropNextReply = true;
                await assert.rejects(v.sync(), /Injected lost reply/);

                await v.restart();
            }

            await v.sync();

            assert.deepEqual(
                await v.paths(),
                extra ? ["a/one", "b/three", "b/two"] : ["a/one", "b/two"]
            );
            assert.equal(v.read("a/one"), "B");
            assert.equal(v.read("b/two"), "A");
        }
    );
}

test("an oversized local file does not rename a peer file", async (t) => {
    const v = await vault(
        t,
        { "n.bin": "large file" },
        { maxFileSizeMB: 5 / (1024 * 1024) }
    );

    await v.put(randomUUID(), "n.bin", "small");
    await v.client.start();

    assert.deepEqual(await v.paths(), ["n.bin"]);
    assert.equal(v.read("n.bin"), "large file");
    assert.deepEqual(v.writes, []);
});

test(
    "a reserved name does not block unrelated uploads",
    { skip: process.platform === "win32" },
    async (t) => {
        const v = await vault(t, { "AUX.md": "local", "safe.md": "normal" });
        await v.client.start();

        assert.deepEqual(await v.paths(), ["_AUX.md", "safe.md"]);
        assert.equal(v.read("_AUX.md"), "local");
    }
);

test("a remote folder change never parks the same unrelated local file in a loop", async (t) => {
    const v = await vault(t, { a: "A", b: "B", z: "Z" });
    await v.client.start();

    const a = await v.id("a"),
        b = await v.id("b"),
        z = await v.id("z");

    await v.put(a, "temp");
    await v.put(b, "a/one");
    await v.put(a, "b/two");
    await v.put(z, "b/three");

    const moves = [];

    v.probes.checkpoint = (label) => {
        if (label.startsWith("native:move-staged:")) {
            moves.push(label);

            if (moves.length > 8)
                throw Error(
                    "Stopped after eight local moves. First three were " +
                        JSON.stringify(moves.slice(0, 3))
                );
        }
    };

    await v.sync();

    assert.equal(v.read("a/one"), "B");
    assert.equal(v.read("b/two"), "A");
    assert.equal(v.read("b/three"), "Z");
});

for (const fail of [false, true]) {
    test(
        (fail ? "retry" : "ordinary sync") +
            " after history reset does not upload text from the discarded branch",
        async (t) => {
            const v = await vault(t, { "x.md": "Due Friday" });
            await v.client.start();

            const id = await v.id("x.md");
            await v.put(id, "x.md", "Due Tuesday");
            await v.client.destroy();

            // Simulate a client whose last complete snapshot belonged to a discarded fork.
            // The real server must then return historyReset for this unknown checkpoint.
            const checkpoint = await v.persistence.load();
            checkpoint.sync.stateTag = "1:" + randomUUID().replaceAll("-", "");

            await v.persistence.save(checkpoint);

            if (fail) {
                v.failReadOf = id;
                await assert.rejects(v.restart(), /Injected read failure/);

                v.failReadOf = undefined;
            }

            await v.restart();

            assert.equal(v.read("x.md"), "Due Tuesday");
            assert.equal(v.writes.length, 1);
        }
    );
}

test("a history reset follows swapped document IDs through an interrupted download", async (t) => {
    const v = await vault(t, { "a.md": "Alpha", "b.md": "Beta" });
    await v.client.start();
    await v.client.destroy();

    const a = await v.id("a.md");
    const b = await v.id("b.md");
    await v.put(a, "temp.md");
    await v.put(b, "a.md");
    await v.put(a, "b.md");

    const checkpoint = await v.persistence.load();
    checkpoint.sync.stateTag = "2:" + randomUUID().replaceAll("-", "");
    await v.persistence.save(checkpoint);

    v.failReadOf = b;
    await assert.rejects(v.restart(), /Injected read failure/);

    v.failReadOf = undefined;
    await v.restart();

    assert.equal(v.read("a.md"), "Beta");
    assert.equal(v.read("b.md"), "Alpha");
    assert.equal(v.writes.length, 2);
    assert.equal((await v.snapshot()).headEventId, 5);
});

test("a create that collides with a deleted UUID keeps identical bytes under a new ID", async (t) => {
    const v = await vault(t);
    const deleted = randomUUID();

    await v.put(deleted, "x.md", "local edit");
    await v.put(deleted, null);
    await v.client.start();
    await v.client.destroy();

    const checkpoint = await v.persistence.load();

    // Force a UUID collision for the new local document.
    checkpoint.sync.docs[deleted] = { path: "x.md" };
    await v.persistence.save(checkpoint);

    v.edit("x.md", "local edit");
    await v.restart();

    assert.notEqual(await v.id("x.md"), deleted);
    assert.equal(v.read("x.md"), "local edit");
    assert.deepEqual(v.writes, ["x.md", "x.md"]);
});

test("recovery checks the request once and downloads only the latest edit, even after a failed download", async (t) => {
    const v = await vault(t, { "x.md": "Due Monday" });
    await v.client.start();

    const id = await v.id("x.md");
    v.edit("x.md", "Due Friday");
    v.dropNextReply = true;

    await assert.rejects(v.sync(), /Injected lost reply/);

    const { requestId } = (await v.persistence.load()).sync.inFlight[id];

    for (let i = 0; i < 65; i++) {
        await v.put(id, "x.md", "Revision " + i);
    }

    await v.put(id, "x.md", "Due Tuesday");

    const { stateTag, documents } = await v.snapshot();
    const latest = `/documents/${id}/versions/${documents[0].contentVersion}/content`;

    v.failReadOf = id;
    await assert.rejects(v.restart(), /Injected read failure/);

    v.failReadOf = undefined;
    await v.restart();

    assert.equal(v.read("x.md"), "Due Tuesday");
    assert.equal(v.writes.length, 2);
    assert.equal(v.statusRequests.length, 1);
    assert.equal(v.contentRequests.length, 2);

    for (const path of v.contentRequests) {
        assert.ok(path.endsWith(latest));
    }

    const [request] = v.statusRequests;

    assert.ok(request.pathname.endsWith(`/documents/${id}/upload-status`));
    assert.equal(request.searchParams.get("requestId"), requestId);
    assert.equal(request.searchParams.get("baseStateTag"), stateTag);
});

for (const interrupt of [false, true]) {
    test(
        interrupt
            ? "a restart after journaling the first conflict move preserves the entire batch"
            : "concurrent binary edits preserve both copies in a single scan",
        async (t) => {
            const names = ["a.bin", "b.bin", "c.bin"];
            const files = Object.fromEntries(
                names.map((name) => [name, "base " + name])
            );
            const v = await vault(t, files);
            await v.client.start();

            for (const name of names) {
                await v.put(await v.id(name), name, "peer " + name);
                v.edit(name, "local " + name);
            }

            const scans = t.mock.method(v.fs, "listFilesRecursively");

            if (interrupt) {
                const save = v.persistence.save.bind(v.persistence);

                v.persistence.save = async (data) => {
                    await save(data);

                    if (
                        Object.values(data.sync.inFlight ?? {}).some(
                            (op) => op.kind === "move"
                        )
                    ) {
                        throw Error("Interrupted before move");
                    }
                };

                await assert.rejects(v.sync(), /Interrupted before move/);
                v.persistence.save = save;
                await v.restart();
            } else {
                await v.sync();

                assert.equal(scans.mock.callCount(), 1);
                assert.equal(v.contentRequests.length, names.length);
            }

            const paths = await v.paths();
            const expected = names.flatMap((name) => [
                "local " + name,
                "peer " + name
            ]);

            assert.deepEqual(paths.map(v.read).sort(), expected.sort());
        }
    );
}
