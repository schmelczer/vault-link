import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { contentHash, parseContentHash } from "sync-client/host";
import { nodeTransport } from "sync-client/node";

test("the Node transport counts file payloads without multipart framing or response metadata", async () => {
    await using server = createServer((request, response) => {
        request.resume();
        request.on("end", () => {
            response.end(
                request.method === "PUT" ? "response metadata" : "hello"
            );
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");

    const url = `http://127.0.0.1:${address.port}`;
    const sent: number[] = [];
    const received: number[] = [];
    const options = {
        headers: {},
        signal: AbortSignal.timeout(3000),
        consume: undefined
    };
    const content = Uint8Array.of(1, 2, 3, 4, 5);

    await nodeTransport(url, {
        ...options,
        body: {
            metadata: "{}",
            file: {
                hash: await contentHash(content),
                size: content.length,
                pump: async (write) => {
                    await write(content.subarray(0, 2));
                    await write(content.subarray(2));
                }
            }
        },
        onProgress: (size) => {
            sent.push(size);
        }
    });
    const reply = await nodeTransport(url, {
        ...options,
        body: undefined,
        onProgress: (size) => {
            received.push(size);
        }
    });

    assert.deepEqual(sent, [2, 5]);
    assert.equal(received.at(-1), 5);
    assert.equal(await reply.text(), "hello");
});

for (const connection of ["keep-alive", "close"]) {
    test(`a 413 stops the source before returning the response (${connection})`, async () => {
        const chunk = Buffer.alloc(64 * 1024);
        const size = 32 * 1024 * 1024;
        let received = 0;
        let sent = 0;
        let closed = false;
        await using server = createServer((request, response) => {
            request.on("data", (bytes: Buffer) => {
                received += bytes.length;

                if (!response.headersSent && received >= chunk.length) {
                    response.writeHead(413, { connection }).end("too large");
                }
            });
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(address !== null && typeof address !== "string");

        const reply = await nodeTransport(`http://127.0.0.1:${address.port}`, {
            headers: {},
            signal: AbortSignal.timeout(3000),
            consume: undefined,
            body: {
                metadata: "{}",
                file: {
                    hash: parseContentHash("0".repeat(64)),
                    size,
                    pump: async (write) => {
                        try {
                            while (sent < size) {
                                await write(chunk);
                                sent += chunk.length;
                                await delay(10);
                            }
                        } finally {
                            closed = true;
                        }
                    }
                }
            }
        });

        assert.equal(reply.status, 413);
        assert.equal(await reply.text(), "too large");
        assert.equal(closed, true);
        assert.ok(sent < size);
        assert.ok(received < size);
    });
}

for (const mode of ["refuse", "unsupported", "late", "abort"]) {
    test(`large Node uploads wait for 100 Continue (${mode})`, async () => {
        const controller = new AbortController();
        const content = Buffer.alloc(2 * 1024 * 1024);
        let pumps = 0;
        let attempts = 0;
        let received = 0;

        await using server = createServer((request, response) => {
            attempts++;
            request.on("data", (chunk: Buffer) => {
                received += chunk.length;
            });
            request.on("end", () => {
                response.end("accepted");
            });
        });

        server.on("checkContinue", (request, response) => {
            attempts++;
            assert.equal(request.headers.expect, "100-continue");
            assert.ok(
                Number(request.headers["content-length"]) > content.length
            );

            if (mode === "abort") {
                controller.abort();
            } else if (mode === "late") {
                // No interim response until the client starts its fallback.
                request.once("data", () => {
                    response.writeContinue();
                });
                request.on("data", (chunk: Buffer) => {
                    received += chunk.length;
                });
                request.on("end", () => {
                    response.end("accepted");
                });
            } else {
                response
                    .writeHead(mode === "refuse" ? 413 : 417)
                    .end("refused");
            }
        });

        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(address !== null && typeof address !== "string");

        const reply = nodeTransport(`http://127.0.0.1:${address.port}`, {
            headers: {},
            signal: AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(5000)
            ]),
            consume: undefined,
            body: {
                metadata: "{}",
                file: {
                    hash: await contentHash(content),
                    size: content.length,
                    pump: async (write) => {
                        pumps++;
                        await write(content);
                    }
                }
            }
        });

        if (mode === "abort") {
            await assert.rejects(reply, { name: "AbortError" });
        } else {
            assert.equal((await reply).status, mode === "refuse" ? 413 : 200);
        }

        assert.equal(attempts, mode === "unsupported" ? 2 : 1);
        assert.equal(pumps, mode === "unsupported" || mode === "late" ? 1 : 0);
        assert.equal(received > content.length, pumps === 1);
    });
}
