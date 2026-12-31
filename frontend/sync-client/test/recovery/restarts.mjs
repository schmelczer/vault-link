import { test } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { vault, full, token, remoteUri } from "./fixtures.mjs";

async function interruptAfterMove(t) {
    const v = await vault(t, { "a.md": "original" });
    await v.client.start();
    const id = await v.id("a.md");
    await v.put(id, "b.md");

    const save = v.persistence.save.bind(v.persistence);
    v.persistence.save = async (record) => {
        if (record.sync.stateTag.startsWith("2:")) {
            throw new Error("Interrupted after moving");
        }

        await save(record);
    };

    await assert.rejects(v.sync(), /Interrupted after moving/);
    v.persistence.save = save;

    assert.equal(v.read("b.md"), "original");
    return { v, id };
}

test("a bound checkpoint cannot be used to seed a different vault", async (t) => {
    const v = await vault(t, { "a.md": "first" });
    await v.client.start();

    const second = "\ufeff" + v.client.settings.vaultName;
    await assert.rejects(
        v.client.setSettings({ vaultName: second }),
        /vault name/
    );

    const url =
        remoteUri + "/vaults/" + encodeURIComponent(second) + "/vault-snapshot";
    const response = await fetch(url, {
        headers: { Authorization: "Bearer " + token }
    });
    assert.ok(response.ok);
    assert.equal((await response.json()).documents.length, 0);
});

test("a retry after publication must not apply the same edit twice", async (t) => {
    const v = await vault(t, { "a.md": "first\nlast" });
    await v.client.start();

    v.edit("a.md", "first\nMY-EDIT");
    await v.put(await v.id("a.md"), "a.md", "REMOTE\nlast");
    v.probes.checkpoint = (label) => {
        if (label === "native:published:a.md") throw full();
    };

    await assert.rejects(v.sync(), /Insufficient storage/);
    const published = v.read("a.md");
    delete v.probes.checkpoint;
    await v.sync();

    assert.equal(published, "REMOTE\nMY-EDIT");
    assert.equal(v.read("a.md"), published);
});

test("a new file occupying a deferred re-download must not replace a different document", async (t) => {
    const v = await vault(t, { "a.bin": "original" });
    await v.client.start();
    const id = await v.id("a.bin");

    unlinkSync(join(v.root, "a.bin"));
    await v.put(id, "b.bin");
    v.probes.write = () => {
        throw full();
    };

    await assert.rejects(v.sync(), /Insufficient storage/);
    delete v.probes.write;
    v.edit("b.bin", "different");
    await v.sync();

    const paths = await v.paths();
    assert.deepEqual(paths.map(v.read).sort(), ["different", "original"]);
});

test("a full disk during a remote deletion still lets an independent upload through", async (t) => {
    const v = await vault(t, { "a.md": "old" });
    await v.client.start();
    const id = await v.id("a.md");

    await v.put(id, null);
    v.edit("z.md", "unrelated");
    v.probes.checkpoint = (label) => {
        if (label === "native:before-unlink:a.md") {
            throw full();
        }
    };

    await assert.rejects(v.sync(), /Insufficient storage/);
    assert.deepEqual(await v.paths(), ["z.md"]);
    assert.equal(v.read("a.md"), "old");

    delete v.probes.checkpoint;
    await v.restart();

    assert.throws(() => v.read("a.md"), /ENOENT/);
    assert.deepEqual(await v.paths(), ["z.md"]);
});

test("a delete undone while its receipt is being persisted never reaches the server", async (t) => {
    const v = await vault(t, { "a.md": "original" });
    await v.client.start();
    const id = await v.id("a.md");
    const save = v.persistence.save.bind(v.persistence);
    v.persistence.save = async (record, ids) => {
        await save(record, ids);

        if (record.sync?.inFlight?.[id]?.path === null) {
            v.edit("a.md", "original");
        }
    };

    unlinkSync(join(v.root, "a.md"));
    await v.sync();

    assert.equal(await v.id("a.md"), id);
    assert.ok(!v.writes.includes(null));
});

test("a failed delete must be canceled when the same file returns", async (t) => {
    const v = await vault(t, { "a.md": "first" });
    await v.client.start();
    const id = await v.id("a.md");

    unlinkSync(join(v.root, "a.md"));
    v.beforePut = async () => {
        throw Error("Offline");
    };

    await assert.rejects(v.sync(), /Offline/);
    v.beforePut = undefined;
    v.edit("a.md", "first");
    await v.sync();

    assert.equal(await v.id("a.md"), id);
    assert.equal(
        v.client.getDocumentSyncingStatus("a.md"),
        "AWAITING_CONFIRMATION"
    );

    await v.put(id, null);
    await v.restart();

    assert.deepEqual(await v.paths(), []);
});

test("a peer deletion after an interrupted incoming rename must stay deleted", async (t) => {
    const { v, id } = await interruptAfterMove(t);

    await v.put(id, null);
    await v.restart();

    assert.deepEqual(await v.paths(), []);
});

test("a user rename after an interrupted incoming rename must survive", async (t) => {
    const { v } = await interruptAfterMove(t);

    v.move("b.md", "c.md");
    await v.restart();

    assert.deepEqual(await v.paths(), ["c.md"]);
});

test("a peer deletion after a committed outbound rename must stay deleted", async (t) => {
    const v = await vault(t, { "a.md": "first" });
    await v.client.start();
    const id = await v.id("a.md");

    v.move("a.md", "b.md");
    v.dropNextReply = true;

    await assert.rejects(v.sync(), /lost reply/);
    await v.put(id, null);
    await v.restart();

    assert.deepEqual(await v.paths(), []);
});

test("a moved local edit must not be marked current with stale server bytes", async (t) => {
    const v = await vault(t, { "a.md": "original" });
    await v.client.start();
    const id = await v.id("a.md");
    await v.put(id, "b.md");

    const save = v.persistence.save.bind(v.persistence);
    v.persistence.save = async (record) => {
        if (record.sync.inFlight?.[id]?.kind === "move") {
            v.edit("a.md", "concurrent");
        }

        await save(record);
    };

    await v.sync();

    assert.equal(v.read("b.md"), "concurrent");
    const remote = (await v.snapshot()).documents[0];
    if (remote.contentVersion === 1) {
        assert.notEqual(
            v.client.getDocumentSyncingStatus("b.md"),
            "UP_TO_DATE"
        );
    }
});

test("a newer save after publication must reach the server or remain pending", async (t) => {
    const v = await vault(t, { "a.md": "base" });
    await v.client.start();
    await v.put(await v.id("a.md"), "a.md", "peer");
    const update = v.fs.writeIfUnchanged.bind(v.fs);

    v.fs.writeIfUnchanged = async (...args) => {
        await update(...args);
        v.edit(args[0], "typed");
        v.client.syncLocallyUpdatedFiles([args[0]]);
    };

    await v.sync();

    assert.equal(v.read("a.md"), "typed");
    if ((await v.snapshot()).headEventId === 2) {
        assert.notEqual(
            v.client.getDocumentSyncingStatus("a.md"),
            "UP_TO_DATE"
        );
    }
});

test("an incomplete receipt keeps the interrupted upload recoverable", async (t) => {
    const v = await vault(t, { "note.bin": "before" });
    await v.client.start();
    v.edit("note.bin", "changed");
    v.dropNextReply = true;

    await assert.rejects(v.sync(), /Injected lost reply/u);

    const { inFlight } = (await v.persistence.load()).sync;
    const writes = v.writes.length;
    assert.ok(inFlight);

    v.intercept = (url) =>
        url.includes("/upload-status")
            ? Response.json({ hasHistory: true })
            : undefined;

    await assert.rejects(v.sync(), /Invalid upload status/u);

    assert.deepEqual((await v.persistence.load()).sync.inFlight, inFlight);
    assert.equal(v.writes.length, writes);

    v.intercept = undefined;
    await v.sync();

    assert.equal((await v.persistence.load()).sync.inFlight, undefined);
    assert.equal(v.writes.length, writes);
    assert.equal(v.read("note.bin"), "changed");
});

for (const later of [null, "a.md"]) {
    test(
        "a temporary local name must stay private after peer " +
            (later ? "revert" : "delete"),
        async (t) => {
            const v = await vault(t, { "a.md": "old" });
            await v.client.start();
            const id = await v.id("a.md");
            await v.put(id, "A.md");

            v.probes.checkpoint = (label) => {
                if (label.startsWith("native:copied:a.md->")) {
                    throw new Error("interrupted during rename");
                }
            };

            await assert.rejects(v.sync(), /interrupted during rename/u);
            delete v.probes.checkpoint;
            await v.put(id, later);
            await v.restart();

            assert.deepEqual(await v.paths(), later ? [later] : []);
        }
    );
}

test("startup verification must survive a snapshot failure", async (t) => {
    const v = await vault(t, { "a.md": "old" });
    const list = v.fs.listFilesRecursively.bind(v.fs);
    const stat = v.fs.stat.bind(v.fs);

    v.fs.stat = async (path) => {
        const result = await stat(path);
        if (result?.kind === "file") result.fingerprint = "coarse";

        return result;
    };

    v.fs.listFilesRecursively = async (options) => {
        const result = await list(options);
        for (const f of result.files) f.stat.fingerprint = "coarse";

        return result;
    };

    await v.client.start();
    v.edit("a.md", "new");
    let once = true;

    v.intercept = async (url) => {
        if (once && url.includes("vault-snapshot")) {
            once = false;
            throw new Error("offline");
        }
    };

    await assert.rejects(v.restart(), /offline/u);
    v.client.syncLocallyUpdatedFiles(["b.md"]);
    await v.client.waitUntilFinished();

    assert.equal(
        (await v.snapshot()).headEventId,
        2,
        "Offline edit still missing from the server"
    );
});
