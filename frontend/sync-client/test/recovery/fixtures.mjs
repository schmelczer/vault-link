import { before, after } from "node:test";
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
    writeFileSync
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";

const {
    DEFAULT_SETTINGS,
    SyncClient,
    fetchTransport,
    SqlitePersistence,
    NodeFileSystemOperations,
    StreamingFiles
} = createRequire(import.meta.url)("../../dist/replay.cjs");

export {
    SqlitePersistence,
    NodeFileSystemOperations,
    PassiveSocket,
    StreamingFiles,
    SyncClient,
    remoteUri,
    scratch,
    token
};

const executable =
    process.platform === "win32" ? "sync_server.exe" : "sync_server";
const bin = fileURLToPath(
    new URL(
        `../../../../sync-server/target/debug/${executable}`,
        import.meta.url
    )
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

    // Removable volumes can report ENOTEMPTY briefly after the server exits.
    await rm(scratch, { recursive: true, force: true, maxRetries: 4 });
});

export function full() {
    return Object.assign(new Error("Out of space"), { code: "ENOSPC" });
}

class PassiveSocket {
    static OPEN = 1;
    readyState = 1;

    constructor() {
        queueMicrotask(() => this.onopen?.());
    }

    close() {
        this.readyState = 3;
    }

    send(data) {
        if (JSON.parse(data).type === "handshake") {
            queueMicrotask(() => this.onmessage?.({ data: '{"type":"pong"}' }));
        }
    }
}

export async function vault(t, files = {}, settings = {}, disk) {
    const vaultName = randomUUID();
    const prefix = remoteUri + "/vaults/" + vaultName;
    const root = join(scratch, vaultName);

    mkdirSync(root);

    const probes = {};
    const native = new NodeFileSystemOperations(root, probes);
    const fs = disk ?? native;
    const preferences = {
        ...DEFAULT_SETTINGS,
        isSyncEnabled: true,
        remoteUri,
        vaultName,
        token,
        networkRetryIntervalMs: 0,
        ...settings
    };
    const state = SqlitePersistence.open(join(scratch, vaultName + ".sqlite"), {
        settings: preferences,
        verifyRoot: native.verifyRoot
    });

    const persistence = {
        // Tests edit loaded checkpoints to simulate interrupted syncs. Keep
        // those edits separate from SQLite's last committed snapshot.
        load: async () => structuredClone(await state.load()),

        async save(data, changed) {
            await state.save(data, changed);
            Object.assign(preferences, data.settings);
        }
    };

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
        const reply = await peer(
            "/documents/" + id,
            {
                baseStateTag: stateTag,
                requestId: randomUUID(),
                path,
                parentVersionId:
                    documents.find((d) => d.documentId === id)?.version ?? null
            },
            text
        );

        assert.equal(reply.type, path === null ? "Deleted" : "Accepted");
    };

    const writes = [];

    const v = {
        root,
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
        intercept: undefined,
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

                    if (
                        writes.length >
                        Math.max(10, Object.keys(files).length * 3)
                    )
                        throw Error(
                            "Too many client PUTs. Targets were " +
                                JSON.stringify(writes.slice(0, 10))
                        );

                    await v.beforePut?.(url, options);
                }

                const intercepted = await v.intercept?.(url, options);
                const response = intercepted ?? (await fetch(url, options));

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

    t.after(async () => {
        await v.client?.destroy();
        state.close();
    });

    await create();

    return v;
}
