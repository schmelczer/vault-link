// Run with npm run test:integration. Each test owns a disposable vault.
// Suppress watcher and socket events to control the order of sync passes.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";

const load = createRequire(import.meta.url);
const { SyncClient, fetchTransport } = load("sync-client");
const { ClientPersistence, NodeFileSystemOperations } = load("sync-client/node");

const bin = fileURLToPath(
    new URL("../../../sync-server/target/debug/sync_server", import.meta.url)
);
const token = randomUUID();
const scratch = mkdtempSync(join(tmpdir(), "sync-recovery-"));
let remoteUri, server;

before(async () => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1");

    await once(probe, "listening");

    const { port } = probe.address();

    await new Promise((resolve) => probe.close(resolve));
    remoteUri = "http://127.0.0.1:" + port;
    mkdirSync(join(scratch, "databases"));

    writeFileSync(
        join(scratch, "config.yml"),
        [
            "database:",
            "  databases_directory_path: databases",
            "server:",
            "  host: 127.0.0.1",
            "  port: " + port,
            "users:",
            "  - name: test",
            "    token: " + token,
            ""
        ].join("\n")
    );

    server = spawn(bin, ["config.yml"], {
        cwd: scratch,
        env: { ...process.env, RUST_LOG: "error" },
        stdio: ["ignore", "ignore", "inherit"]
    });

    await once(server, "spawn");

    for (let i = 0; i < 100; i++) {
        if (server.exitCode !== null) throw Error("Test server exited early");

        const check = await fetch(remoteUri + "/vaults/test/config", {
            headers: { Authorization: "Bearer " + token }
        }).catch(() => undefined);

        if (check?.ok && (await check.json()).isAuthenticated) return;

        await delay(50);
    }

    throw Error("Test server did not become ready");
});

after(async () => {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
        const done = once(server, "exit");
        server.kill();

        await done;
    }

    rmSync(scratch, { recursive: true, force: true });
});

class PassiveSocket {
    static OPEN = 1;
    readyState = 0;

    close() {
        this.readyState = 3;
    }

    send() {}
}

async function vault(t, files = {}, settings = {}) {
    const vaultName = randomUUID();
    const prefix = remoteUri + "/vaults/" + vaultName;
    const root = join(scratch, vaultName);

    mkdirSync(root);

    const probes = {};
    const fs = new NodeFileSystemOperations(root, probes);
    const persistence = new ClientPersistence(
        join(scratch, vaultName + ".json")
    );

    await persistence.save({
        settings: {
            isSyncEnabled: true,
            remoteUri,
            vaultName,
            token,
            networkRetryIntervalMs: 0,
            ...settings
        }
    });

    const peer = async (path, metadata, text) => {
        const form = new FormData();

        if (metadata) {
            form.set(
                "metadata",
                JSON.stringify({ ...metadata, deviceId: "peer" })
            );

            if (text !== undefined) {
                const hash = createHash("sha256").update(text).digest("hex");

                form.set("sha256", hash);
                form.set("file", new Blob([text]), "file");
            }
        }

        const response = await fetch(prefix + path, {
            headers: { Authorization: "Bearer " + token },
            ...(metadata && { method: "PUT", body: form })
        });

        assert.ok(response.ok, "Peer request failed, HTTP " + response.status);
        return response.json();
    };

    const snapshot = () => peer("/vault-snapshot");

    const put = async (id, path, text) => {
        const { stateTag, documents } = await snapshot();
        const reply = await peer("/documents/" + id, {
            baseStateTag: stateTag,
            requestId: randomUUID(),
            path,
            parentVersionId:
                documents.find((d) => d.documentId === id)?.version ?? null,
        }, text);

        assert.equal(reply.type, path === null ? "Deleted" : "Accepted");
    };

    const writes = [];

    const v = {
        fs,
        probes,
        persistence,
        snapshot,
        put,
        writes,
        paths: async () =>
            (await snapshot()).documents.map((d) => d.path).sort(),
        id: async (name) =>
            (await snapshot()).documents.find((d) => d.path === name)
                .documentId,
        edit: (name, text) => writeFileSync(join(root, name), text),
        read: (name) => readFileSync(join(root, name), "utf8"),
        move: (from, to) => renameSync(join(root, from), join(root, to)),
        mkdir: (name) => mkdirSync(join(root, name)),
        sync: async () => {
            v.client.requestSync();
            await v.client.waitUntilFinished();
        },
        restart: async () => {
            await v.client?.destroy();
            await create();
            await v.client.start();
        },
        statusRequests: [],
        contentRequests: [],
        beforePut: undefined,
        failReadOf: undefined,
        dropNextReply: false
    };

    const create = async () => {
        v.client = await SyncClient.create({
            fs,
            persistence,
            webSocket: PassiveSocket,
            transport: fetchTransport(async (url, options) => {
                if (url.includes("/upload-status")) {
                    v.statusRequests.push(new URL(url));
                }

                if (url.includes("/versions/")) {
                    v.contentRequests.push(new URL(url).pathname);
                }

                if (
                    v.failReadOf &&
                    url.includes("/documents/" + v.failReadOf + "/versions/")
                )
                    throw Error("Injected read failure");

                const isPut = options.method === "PUT";

                if (isPut) {
                    writes.push(JSON.parse(options.body.get("metadata")).path);

                    if (writes.length > 10)
                        throw Error(
                            "Stopped after 10 client PUTs. Targets were " +
                                JSON.stringify(writes.slice(0, 10))
                        );

                    await v.beforePut?.(url, options);
                }

                const response = await fetch(url, options);

                if (isPut && v.dropNextReply) {
                    v.dropNextReply = false;
                    assert.equal((await response.json()).type, "Accepted");

                    throw Error("Injected lost reply");
                }

                return response;
            })
        });
    };

    for (const [path, content] of Object.entries(files)) v.edit(path, content);

    await create();
    t.after(() => v.client.destroy());

    return v;
}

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

async function timeOutUpload(v) {
    let deliver;
    v.beforePut = (url, options) => {
        deliver = () => fetch(url, options);
        throw Error("Injected timeout");
    };

    await assert.rejects(v.sync(), /Injected timeout/);
    v.beforePut = undefined;
    return deliver;
}

async function retryWithLateCommit(v, deliver) {
    v.beforePut = async () => {
        v.beforePut = undefined;
        const response = await deliver();
        assert.equal((await response.json()).type, "Accepted");
    };

    await v.sync();

    if (v.beforePut) {
        // A revert needs no new PUT. The old request can still arrive
        // after the scan and its receipt must survive a restart.
        await v.beforePut();
        await v.restart();
    }
}

for (const draft of ["a.md", "c.md"]) {
    test("a late rename preserves the latest destination " + draft, async (t) => {
        const v = await vault(t, { "a.md": "Hello" });
        await v.client.start();
        v.move("a.md", "b.md");
        const deliver = await timeOutUpload(v);

        v.move("b.md", draft);
        await retryWithLateCommit(v, deliver);

        assert.deepEqual(await v.paths(), [draft]);
    });
}

for (const delayed of [false, true]) {
    test(`a restored note survives a timed-out deletion (late commit: ${delayed})`, async (t) => {
        const v = await vault(t, { "note.md": "Hello" });
        await v.client.start();
        const original = await v.id("note.md");
        await v.fs.deleteFile("note.md");
        const deliver = await timeOutUpload(v);

        v.edit("note.md", "Hello");
        if (delayed) {
            await v.sync();
        }

        const response = await deliver();
        assert.equal((await response.json()).type, "Deleted");

        await v.restart();

        assert.equal(v.read("note.md"), "Hello");
        assert.deepEqual(await v.paths(), ["note.md"]);
        assert.notEqual(await v.id("note.md"), original);
    });
}

for (const draft of ["Hello world!", "Hello", null]) {
    test(`a late upload preserves a subsequent edit, revert or delete (${draft})`, async (t) => {
        const v = await vault(t, { "note.md": "Hello" });
        await v.client.start();
        const id = await v.id("note.md");
        v.edit("note.md", "Hello world");
        const deliver = await timeOutUpload(v);

        if (draft === null) {
            await v.fs.deleteFile("note.md");
        } else {
            v.edit("note.md", draft);
        }

        await retryWithLateCommit(v, deliver);

        if (draft === null) {
            assert.deepEqual(await v.paths(), []);
        } else {
            assert.equal(v.read("note.md"), draft);
            assert.equal((await v.snapshot()).headEventId, 3);
        }

        const { sync } = await v.persistence.load();
        assert.equal(sync.docs[id]?.unconfirmed, undefined);
        assert.equal(sync.inFlight, undefined);
    });
}

test("recovery checks every superseded write against the same parent", async (t) => {
    const v = await vault(t, { "note.md": "Hello" });
    await v.client.start();
    v.edit("note.md", "Hello ");
    await timeOutUpload(v);
    v.edit("note.md", "Hello world");
    const deliver = await timeOutUpload(v);

    v.edit("note.md", "Hello world!");
    await retryWithLateCommit(v, deliver);

    assert.equal(v.statusRequests.length, 2);
    assert.equal(v.read("note.md"), "Hello world!");
});

async function interruptedDownload(t) {
    const v = await vault(t, { "note.md": "Hello" });
    await v.client.start();
    await v.put(await v.id("note.md"), "note.md", "Hello world");
    v.probes.checkpoint = (label) => {
        if (label === "native:published:note.md") {
            throw Error("Interrupted after publishing");
        }
    };

    await assert.rejects(v.sync(), /Interrupted after publishing/);
    assert.equal(v.read("note.md"), "Hello world");

    delete v.probes.checkpoint;
    return v;
}

for (const edit of ["Hello world!", "Hello"]) {
    test(`recovery respects a local edit after publication (${edit})`, async (t) => {
        const v = await interruptedDownload(t);

        v.edit("note.md", edit);
        await v.restart();

        assert.equal(v.read("note.md"), edit);
        assert.deepEqual(await v.paths(), ["note.md"]);
        assert.equal((await v.snapshot()).headEventId, 3);
    });
}

test("a revert saved by replacing the file survives an ambiguous interrupted download", async (t) => {
    const v = await interruptedDownload(t);
    v.edit("replacement.md", "Hello");

    v.move("replacement.md", "note.md");
    await v.restart();

    const paths = await v.paths();
    assert.deepEqual(paths.map(v.read).sort(), ["Hello", "Hello world"]);
});

test("a conflicted retry recovers an edit that committed after the retry snapshot", async (t) => {
    const v = await vault(t, { "a.md": "Due Monday" });
    await v.client.start();

    const id = await v.id("a.md");
    let deliverOriginal;

    v.edit("a.md", "Due Friday");
    v.beforePut = (url, options) => {
        deliverOriginal = () => fetch(url, options);
        throw Error("Injected timeout");
    };

    await assert.rejects(v.sync(), /Injected timeout/);

    const { requestId } = (await v.persistence.load()).sync.inFlight[id];

    // The retry sees the original parent. Both edits land before its PUT.
    v.beforePut = async () => {
        v.beforePut = undefined;

        const response = await deliverOriginal();

        assert.equal((await response.json()).type, "Accepted");

        await v.put(id, "a.md", "Due Tuesday");
    };

    await v.sync();

    assert.equal(v.statusRequests.length, 1);
    assert.equal(v.statusRequests[0].searchParams.get("requestId"), requestId);
    assert.equal(v.writes.length, 3);
    assert.equal(v.read("a.md"), "Due Tuesday");
    assert.equal((await v.snapshot()).headEventId, 3);
    assert.equal((await v.persistence.load()).sync.inFlight, undefined);
});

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
            const files = Object.fromEntries(names.map((name) => [name, "base " + name]));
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

                    if (Object.values(data.sync.inFlight ?? {}).some((op) => op.kind === "move")) {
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
            const expected = names.flatMap((name) => ["local " + name, "peer " + name]);

            assert.deepEqual(paths.map(v.read).sort(), expected.sort());
        }
    );
}
