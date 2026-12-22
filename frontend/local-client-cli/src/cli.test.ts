import { test } from "node:test";
import { buffer } from "node:stream/consumers";
import { createHash } from "node:crypto";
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

const executable = path.resolve(__dirname, "../dist/cli.js");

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
    const root = path.join(base, "notes");

    await fs.mkdir(root);

    const configPath = path.join(root, "private[config].yaml");
    await fs.writeFile(configPath, "token: test\n");

    const healthReservation = createServer();
    healthReservation.listen(0, "127.0.0.1");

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

            send({
                serverVersion: "test",
                supportedApiVersion: 8,
                isAuthenticated: true,
                mergeableFileExtensions: ["md"]
            });
        } else if (url.pathname.endsWith("/vault-snapshot")) {
            send({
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
                const document = {
                    documentId: id,
                    path: body.path,
                    version: head,
                    contentVersion: head,
                    contentSize: file?.size ?? 0,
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
        (await fetch("http://127.0.0.1:" + health + "/health")).status;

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
    await fs.symlink(path.join(base, "outside"), path.join(root, "note.md"));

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

    await fs.rename(root, root + "-saved");
    await fs.mkdir(root);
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
    assert.deepEqual(await exited, [0, null]);

    await fs.rmdir(root);
    await fs.rename(root + "-saved", root);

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
        assert.deepEqual(await ended, [0, null]);
    } finally {
        if (restarted.exitCode === null && restarted.signalCode === null) {
            restarted.kill("SIGKILL");
        }

        await ended;
    }
});
