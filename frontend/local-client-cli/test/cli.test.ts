import { test } from "node:test";
import { buffer } from "node:stream/consumers";
import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { Server } from "node:net";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { HEALTH_HOST, HEALTH_PATH } from "../src/consts";
import { serveHealth } from "../src/health";
import { createTestMount } from "./test-mount";

const executable = path.resolve(__dirname, "../dist/cli.js");

const serverConfig = {
    cursorHeartbeatMs: 15_000,
    supportedApiVersion: 9,
    serverVersion: "test",
    isAuthenticated: true,
    mergeableFileExtensions: ["md"]
};

function portOf(server: Server): number {
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");

    return address.port;
}

async function until(
    check: () => boolean | Promise<boolean>,
    diagnostics: () => string
): Promise<void> {
    const deadline = Date.now() + 10_000;

    while (!(await check())) {
        if (Date.now() > deadline) {
            assert.fail(diagnostics());
        }

        await delay(40);
    }
}

test("built CLI retries, watches, reports live health, protects missing mounts and releases its writer lock", async (t) => {
    const base = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-cli-"));
    const { root, replace, restore } = await createTestMount(base);

    const configPath = path.join(root, "private[config].yaml");
    await fs.writeFile(
        configPath,
        "token: test\nignore_patterns: ['#private/**']\n"
    );

    for (const file of [
        "child/.vaultlink/state.sqlite",
        "child/.VaUlT-LiNk-SyNc/recovery/copy.data",
        "#private/draft.md"
    ]) {
        const name = path.join(root, file);
        await fs.mkdir(path.dirname(name), { recursive: true });
        await fs.writeFile(name, "excluded");
    }

    const healthReservation = createServer();
    healthReservation.listen(0, HEALTH_HOST);

    await once(healthReservation, "listening");

    const health = portOf(healthReservation);

    await healthReservation[Symbol.asyncDispose]();

    let online = false;
    let configs = 0;
    let head = 0;
    const docs = new Map<
        string,
        {
            documentId: string;
            path: string;
            version: number;
            contentVersion: number;
            contentSize: number;
            contentHash: string;
        }
    >();
    const deletes: string[] = [];
    const attachmentReply = Promise.withResolvers<undefined>();
    let attachmentUpload: { id: string; requestId: string } | undefined =
        undefined;
    let recoveredUpload = false;

    async function handle(
        req: IncomingMessage,
        res: ServerResponse
    ): Promise<void> {
        const send = (value: object): void => {
            res.writeHead(200, { "content-type": "application/json" }).end(
                JSON.stringify(value)
            );
        };

        if (req.headers.authorization !== "Bearer test") {
            res.writeHead(401).end();
            return;
        }

        const url = new URL(req.url ?? "/", "http://localhost");

        if (url.pathname.endsWith("/config")) {
            configs++;

            if (!online) {
                res.writeHead(503).end();
                return;
            }

            send(serverConfig);
        } else if (url.pathname.endsWith("/vault-snapshot")) {
            send({
                ...(url.searchParams.has("baseStateTag") && {
                    historyReset: false
                }),
                headEventId: head,
                stateTag: head + ":test",
                documents: [...docs.values()]
            });
        } else if (url.pathname.endsWith("/upload-status")) {
            assert.ok(attachmentUpload);
            assert.equal(
                url.pathname,
                `/vaults/notes/documents/${attachmentUpload.id}/upload-status`
            );
            assert.equal(
                url.searchParams.get("requestId"),
                attachmentUpload.requestId
            );
            assert.equal(url.searchParams.get("baseStateTag"), head + ":test");

            recoveredUpload = true;
            send({ version: head, hasHistory: true });
        } else if (req.method === "PUT") {
            const type = req.headers["content-type"];

            assert.ok(type !== undefined);
            assert.match(type, /^multipart\/form-data; boundary=/u);

            const bytes = await buffer(req);

            assert.equal(bytes.length, Number(req.headers["content-length"]));

            const form = await new Response(new Uint8Array(bytes), {
                headers: { "Content-Type": type }
            }).formData();
            const metadata = form.get("metadata");
            const file = form.get("file");

            assert.ok(typeof metadata === "string");
            assert.ok(file === null || file instanceof File);
            assert.equal(
                form.get("sha256"),
                file &&
                    createHash("sha256")
                        .update(new Uint8Array(await file.arrayBuffer()))
                        .digest("hex")
            );

            const body: unknown = JSON.parse(metadata);

            assert.ok(
                body !== null &&
                    typeof body === "object" &&
                    "requestId" in body &&
                    typeof body.requestId === "string" &&
                    "deviceId" in body &&
                    typeof body.deviceId === "string" &&
                    body.deviceId.length > 0 &&
                    "path" in body &&
                    (body.path === null || typeof body.path === "string")
            );

            const id = req.url?.split("/").pop();
            assert.ok(id !== undefined && id.length > 0);

            head++;

            if (body.path === null) {
                deletes.push(id);
                docs.delete(id);

                send({
                    type: "Deleted",
                    documentId: id,
                    vaultUpdateId: head,
                    stateTag: head + ":test"
                });
            } else {
                const contentHash =
                    form.get("sha256") ?? docs.get(id)?.contentHash;
                assert.ok(typeof contentHash === "string");

                const document = {
                    documentId: id,
                    path: body.path,
                    version: head,
                    contentVersion: head,
                    contentSize: file?.size ?? 0,
                    contentHash,
                    updatedDate: new Date().toISOString(),
                    userId: "user",
                    deviceId: "test"
                };

                docs.set(id, document);

                // Lose the mount after the server commits, before the CLI can
                // persist the acknowledgement. Restart must recover this write.
                if (body.path === "café.bin") {
                    attachmentUpload = { id, requestId: body.requestId };
                    await attachmentReply.promise;
                }

                send({ type: "Accepted", document, stateTag: head + ":test" });
            }
        } else {
            res.writeHead(404).end();
        }
    }

    const server = createServer((req, res) => {
        void handle(req, res).catch((error: unknown) =>
            res.destroy(error instanceof Error ? error : Error(String(error)))
        );
    });

    const sockets = new WebSocketServer({ server });
    sockets.on("connection", (socket) => {
        socket.once("message", () => {
            socket.send(
                JSON.stringify({ type: "vaultChanged", headEventId: head })
            );
        });
    });
    server.listen(0, "127.0.0.1");

    await once(server, "listening");

    const remote = "http://127.0.0.1:" + portOf(server);
    const env = Object.fromEntries(
        Object.entries(process.env).filter(
            ([key]) => !key.startsWith("VAULTLINK_")
        )
    );

    Object.assign(env, {
        VAULTLINK_HEALTH_PORT: String(health),
        VAULTLINK_CONFIG: configPath
    });

    const args = [
        executable,
        "-l",
        root,
        "-r",
        remote,
        "-v",
        "Notes",
        "--log-level",
        "DEBUG"
    ];

    const start = (): ChildProcessByStdio<null, Readable, Readable> =>
        spawn(process.execPath, args, {
            env,
            stdio: ["ignore", "pipe", "pipe"]
        });

    const child = start();
    const exited = once(child, "exit");
    let output = "";

    child.stdout.on("data", (chunk) => {
        output += chunk;
    });
    child.stderr.on("data", (chunk) => {
        output += chunk;
    });
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
        }

        await exited;

        for (const socket of sockets.clients) {
            socket.terminate();
        }

        sockets.close();
        server.closeAllConnections();

        await server[Symbol.asyncDispose]();

        await fs.rm(base, { recursive: true, force: true });
    });

    const status = async (): Promise<number> =>
        (await fetch(`http://${HEALTH_HOST}:${health}${HEALTH_PATH}`)).status;

    const diagnostic = (): string => output;

    await until(() => configs > 0, diagnostic);
    assert.equal(await status(), 503);

    const competing = spawnSync(process.execPath, args, {
        env,
        encoding: "utf8",
        timeout: 3000
    });

    assert.match(competing.stderr, /Another client owns/);

    online = true;
    await until(async () => (await status()) === 200, diagnostic);

    assert.equal(docs.size, 0);
    assert.match(output, /Nested vault metadata in child/u);

    const probe = spawnSync(process.execPath, [executable, "healthcheck"], {
        env,
        encoding: "utf8"
    });

    assert.equal(probe.status, 0, probe.stderr);

    const nested = path.join(root, "project", ".GIT");
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(path.join(nested, "config"), "private");
    await fs.writeFile(path.join(root, "note.md"), "x");

    await until(
        () => [...docs.values()].some((doc) => doc.path === "note.md"),
        diagnostic
    );

    await fs.unlink(path.join(root, "note.md"));
    await fs.symlink(
        path.join(base, "outside"),
        path.join(root, "note.md"),
        "junction"
    );

    const attachment = Buffer.concat([
        Buffer.alloc(65536, 255),
        Buffer.from([0, 13, 10])
    ]);

    await fs.writeFile(path.join(root, "café.bin"), attachment);

    await until(
        () =>
            [...docs.values()].some(
                (doc) =>
                    doc.path === "café.bin" &&
                    doc.contentSize === attachment.length
            ),
        diagnostic
    );

    assert.equal(docs.size, 2);
    assert.deepEqual(deletes, []);

    await replace();
    attachmentReply.resolve(undefined);

    for (const socket of sockets.clients) {
        socket.send(
            JSON.stringify({ type: "vaultChanged", headEventId: head + 1 })
        );
    }

    await until(
        async () => (await status()) === 503 && output.includes("replaced"),
        diagnostic
    );

    assert.deepEqual(deletes, []);
    assert.deepEqual(await fs.readdir(root), []);

    child.kill("SIGTERM");
    // Windows terminates the child immediately. Restart must release the
    // writer lock and recover the pending upload even after a forced exit.
    assert.deepEqual(
        await exited,
        process.platform === "win32" ? [null, "SIGTERM"] : [0, null]
    );

    await restore();

    const restarted = start();
    const ended = once(restarted, "exit");
    restarted.stderr.on("data", (chunk) => {
        output += chunk;
    });

    try {
        await until(async () => {
            try {
                return (await status()) === 200;
            } catch {
                return false;
            }
        }, diagnostic);

        assert.ok(recoveredUpload);
        assert.equal(head, 2);
        assert.deepEqual(deletes, []);

        restarted.kill("SIGINT");
        assert.deepEqual(
            await ended,
            process.platform === "win32" ? [null, "SIGINT"] : [0, null]
        );
    } finally {
        if (restarted.exitCode === null && restarted.signalCode === null) {
            restarted.kill("SIGKILL");
        }

        await ended;
    }
});

for (const retryConfig of [false, true]) {
    test(`the CLI exits if the WebSocket upgrade fails (config retry: ${retryConfig})`, async (t) => {
        const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-socket-"));
        t.after(async () => fs.rm(root, { recursive: true, force: true }));

        const config = "GET /vaults/notes/config";
        const requests: string[] = [];
        const server = createServer((req, res) => {
            requests.push(`${req.method} ${req.url}`);

            if (req.url?.endsWith("/config") === true) {
                if (retryConfig && requests.length === 1) {
                    res.writeHead(503).end();
                    return;
                }

                res.end(JSON.stringify(serverConfig));
                return;
            }

            res.writeHead(404).end();
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        t.after(async () => server[Symbol.asyncDispose]());

        const child = spawn(
            process.execPath,
            [
                executable,
                "-l",
                root,
                "-r",
                "http://127.0.0.1:" + portOf(server),
                "-v",
                "notes",
                "-t",
                "test"
            ],
            { timeout: 5000 }
        );
        const [stderr] = await Promise.all([
            buffer(child.stderr),
            once(child, "close")
        ]);

        assert.equal(child.exitCode, 1, stderr.toString());
        assert.match(stderr.toString(), /WebSocket/u);
        assert.deepEqual(requests, [
            ...(retryConfig ? [config] : []),
            config,
            "GET /vaults/notes/ws"
        ]);
    });
}

test("CLI preview exits after read-only requests and leaves staging files alone", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-preview-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const staged = ".vaultlink-write-00000000-0000-0000-0000-000000000001.tmp";
    const config = path.join(root, "config.yaml");

    await fs.writeFile(path.join(root, "local.md"), "local");
    await fs.writeFile(path.join(root, staged), "unfinished");
    await fs.writeFile(
        config,
        "token: preview-test-token\nignore_patterns: ['#private/**']\n"
    );
    await fs.mkdir(path.join(root, "#private"));
    await fs.writeFile(path.join(root, "#private", "draft.md"), "excluded");
    const recovery = path.join(root, "child", ".vault-link-sync", "recovery");
    await fs.mkdir(recovery, { recursive: true });
    await fs.writeFile(path.join(recovery, "copy.data"), "excluded");

    const requests: string[] = [];
    const server = createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`);

        const data =
            req.url?.endsWith("/config") === true
                ? serverConfig
                : {
                      headEventId: 0,
                      stateTag: "0:empty",
                      documents: []
                  };

        res.end(JSON.stringify(data));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => server[Symbol.asyncDispose]());

    const preview = async (folder: string): Promise<string> => {
        const run = spawn(
            process.execPath,
            [
                executable,
                "--preview",
                "--config",
                config,
                "-r",
                "http://127.0.0.1:" + portOf(server),
                "-v",
                "notes",
                "-l",
                folder
            ],
            { timeout: 10_000 }
        );

        const [stdout, stderr] = await Promise.all([
            buffer(run.stdout),
            buffer(run.stderr),
            once(run, "close")
        ]);

        assert.equal(run.exitCode, 0, stderr.toString());
        return stdout.toString();
    };

    const initial = await fs.readdir(root);

    const invalid = spawnSync(
        process.execPath,
        [
            executable,
            "--config",
            config,
            "-r",
            "http://127.0.0.1:" + portOf(server),
            "-v",
            "notes",
            "-l",
            root,
            "--ignore-pattern",
            "--preview"
        ],
        { encoding: "utf8", timeout: 3000 }
    );

    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Missing option value before --preview/u);
    assert.deepEqual(await fs.readdir(root), initial);
    assert.deepEqual(requests, []);

    const result = await preview(root);
    const missing = await preview(path.join(root, "not-created"));

    assert.match(result, /Uploads \(1\)\s+local\.md/u);
    assert.doesNotMatch(
        result,
        /preview-test-token|config\.yaml|vaultlink-write|draft\.md|copy\.data/u
    );
    assert.match(missing, /Uploads \(0\)/u);
    assert.deepEqual(await fs.readdir(root), initial);
    assert.equal(
        await fs.readFile(path.join(root, staged), "utf8"),
        "unfinished"
    );
    assert.deepEqual(requests, [
        "GET /vaults/notes/config",
        "GET /vaults/notes/vault-snapshot",
        "GET /vaults/notes/config",
        "GET /vaults/notes/vault-snapshot"
    ]);
});

test("healthcheck supports loopback ports restricted by fetch", async (t) => {
    const port = 6000;
    const close = await serveHealth(port, () => "healthy").catch(
        (error: unknown) => {
            if (
                error instanceof Error &&
                "code" in error &&
                error.code === "EADDRINUSE"
            ) {
                t.skip("Port 6000 already in use");
                return undefined;
            }

            throw error;
        }
    );
    if (!close) {
        return;
    }

    t.after(close);

    const probe = spawn(process.execPath, [executable, "healthcheck"], {
        env: {
            ...process.env,
            VAULTLINK_CONFIG: undefined,
            VAULTLINK_HEALTH_PORT: String(port)
        },
        timeout: 5000
    });
    const [stdout, stderr] = await Promise.all([
        buffer(probe.stdout),
        buffer(probe.stderr),
        once(probe, "close")
    ]);

    assert.equal(probe.exitCode, 0, stderr.toString());
    assert.equal(stdout.toString().trim(), "healthy");
});

test("a transient config error cannot hide a permanent failure after the handshake", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-startup-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    let requests = 0;
    const server = createServer((req, res) => {
        if (++requests === 1) {
            res.writeHead(503).end();
        } else if (req.url?.endsWith("/config") === true) {
            res.end(JSON.stringify(serverConfig));
        } else {
            res.writeHead(403).end();
        }
    });
    const url = await connectServer(server);
    t.after(async () => server[Symbol.asyncDispose]());

    const child = spawn(
        process.execPath,
        [executable, "-l", root, "-r", url, "-v", "notes", "-t", "test"],
        { timeout: 5000 }
    );
    const [stderr] = await Promise.all([
        buffer(child.stderr),
        once(child, "close")
    ]);

    assert.equal(child.exitCode, 1, stderr.toString());
    assert.match(stderr.toString(), /HTTP 403/u);
    assert.equal(requests, 3);
});

test("large snapshots fit the configured heap in preview, initial sync and restart", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-heap-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const count = 10_000;
    const snapshot = JSON.stringify({
        headEventId: count,
        stateTag: count + ":test",
        documents: Array.from({ length: count }, (_, index) => ({
            documentId: randomUUID(),
            path: "ignored/" + index + ".md",
            version: index + 1,
            contentVersion: index + 1,
            contentSize: 10,
            contentHash: "0".repeat(64),
            updatedDate: "2026-01-01T12:00:00Z",
            userId: "user",
            deviceId: "test"
        }))
    });
    const server = createServer((req, res) => {
        if (req.url?.endsWith("/config") === true) {
            res.end(JSON.stringify(serverConfig));
        } else if (req.headers["if-none-match"] !== undefined) {
            res.writeHead(304).end();
        } else {
            res.end(snapshot);
        }
    });
    const url = await connectServer(server);
    t.after(async () => server[Symbol.asyncDispose]());

    for (const preview of [true, false, false]) {
        const child = spawn(
            process.execPath,
            [
                executable,
                "-l",
                root,
                "-r",
                url,
                "-v",
                "notes",
                "-t",
                "test",
                "--ignore-pattern",
                "ignored/**",
                "--log-level",
                "DEBUG",
                ...(preview ? ["--preview"] : [])
            ],
            {
                env: {
                    ...process.env,
                    NODE_OPTIONS: "--max-old-space-size=256"
                },
                timeout: 15_000
            }
        );
        let output = "";
        child.stdout.on("data", (chunk) => {
            output += chunk;

            if (!preview && output.includes("Sync status: idle")) {
                child.kill("SIGTERM");
            }
        });
        const [stderr] = await Promise.all([
            buffer(child.stderr),
            once(child, "close")
        ]);

        assert.match(
            output,
            preview ? /Downloads \(0\)/u : /Sync status: idle/u,
            stderr.toString()
        );

        if (preview || process.platform !== "win32") {
            assert.equal(child.exitCode, 0, stderr.toString());
        }
    }
});

async function connectServer(
    server: ReturnType<typeof createServer>
): Promise<string> {
    const sockets = new WebSocketServer({ server });
    sockets.on("connection", (socket) => {
        socket.once("message", () => {
            socket.send(
                JSON.stringify({ type: "vaultChanged", headEventId: 0 })
            );
        });
    });
    server.listen(0, "127.0.0.1");

    await once(server, "listening");

    return "http://127.0.0.1:" + portOf(server);
}
