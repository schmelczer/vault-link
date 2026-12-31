import {
    parseDeviceId,
    parseRequestId,
    parseStateTag,
    parseVaultUpdateId,
    parseRelativePath,
    parseContentHash
} from "../../src/domain";
import { testId } from "../values";
import { createHash } from "node:crypto";
import { SUPPORTED_API_VERSION } from "../../src/consts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { toHashedSnapshot } from "../../src/utils/content-utils";
import { systemClock } from "../../src/services/clock";
import {
    DEFAULT_SETTINGS,
    type SyncSettings
} from "../../src/persistence/settings";
import { SyncError, SyncResetError } from "../../src/errors/errors";
import {
    ContentLimitExceeded,
    fetchTransport,
    SyncService
} from "../../src/services/sync-service";

const getSettings = (): SyncSettings => ({
    ...DEFAULT_SETTINGS,
    remoteUri: "http://test",
    vaultName: "test",
    requestTimeoutMs: 1000
});

const validConfig = {
    cursorHeartbeatMs: 15_000,
    supportedApiVersion: SUPPORTED_API_VERSION,
    isAuthenticated: true,
    mergeableFileExtensions: ["md"],
    serverVersion: "test"
};

const emptySnapshot = {
    headEventId: 0,
    stateTag: "0:empty",
    documents: []
};

test("history requires a digest and downloaded bytes must match it", async () => {
    const version = {
        documentId: testId("note"),
        vaultUpdateId: parseVaultUpdateId(1),
        stateTag: parseStateTag("1:head"),
        contentSize: 3
    };
    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        async (url) =>
            url.includes("/history")
                ? Response.json([version])
                : new Response("abc")
    );
    service.session = new AbortController().signal;

    await assert.rejects(
        service.getDocumentHistory(testId("note"), 1),
        /content hash/u
    );
    await assert.rejects(
        service.getDocumentVersionContent({
            ...version,
            contentHash: parseContentHash("0".repeat(64))
        }),
        /saved digest/u
    );
});

test("bounded history reads use the normal deadline even on a streaming transport", async () => {
    const deadlines: number[] = [];
    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        fetchTransport(async () => new Response("abc")),
        {
            ...systemClock,
            timeoutSignal: (ms): AbortSignal => {
                deadlines.push(ms);
                return new AbortController().signal;
            }
        }
    );
    service.session = new AbortController().signal;

    const bytes = await service.getDocumentVersionContent(
        {
            documentId: testId("note"),
            vaultUpdateId: parseVaultUpdateId(1),
            stateTag: parseStateTag("1:head"),
            contentHash: parseContentHash(
                createHash("sha256").update("abc").digest("hex")
            )
        },
        { limit: 1024 }
    );

    assert.equal(new TextDecoder().decode(bytes), "abc");
    assert.deepEqual(deadlines, [getSettings().requestTimeoutMs]);
});

test("only file uploads can defer a 413 until the next sync", async () => {
    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        async () => new Response("too large", { status: 413 })
    );
    service.session = new AbortController().signal;
    const request = {
        requestId: parseRequestId(crypto.randomUUID()),
        baseStateTag: parseStateTag("1:checkpoint"),
        parentVersionId: parseVaultUpdateId(1),
        path: parseRelativePath("note.md")
    };

    await assert.rejects(
        service.putDocument(
            testId("doc"),
            request,
            await toHashedSnapshot({ content: new Uint8Array() })
        ),
        {
            failure: {
                kind: "storage",
                action: "reduceFileSize",
                retry: "nextSync",
                status: 413,
                path: "note.md"
            }
        }
    );
    await assert.rejects(service.putDocument(testId("doc"), request), {
        failure: {
            kind: "protocol",
            action: "checkServer",
            retry: "manual",
            status: 413
        }
    });
});

test("uploads distinguish empty bytes from a rename without content", async () => {
    const bodies: unknown[] = [];

    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        fetchTransport(async (_, options) => {
            assert.equal(options?.method, "PUT");

            assert.ok(options.body instanceof FormData);
            assert.deepEqual(
                [...new Headers(options.headers).keys()],
                ["authorization"]
            );

            const file = options.body.get("file");
            assert.ok(file === null || file instanceof File);

            bodies.push([
                options.body.has("sha256"),
                file && new Uint8Array(await file.arrayBuffer())
            ]);

            return Response.json({ type: "Conflict", headEventId: 1 });
        })
    );

    const request = {
        requestId: parseRequestId(crypto.randomUUID()),
        baseStateTag: parseStateTag("1:checkpoint"),
        parentVersionId: parseVaultUpdateId(1),
        path: parseRelativePath("new.bin")
    };

    service.session = new AbortController().signal;
    await service.putDocument(
        testId("doc"),
        request,
        await toHashedSnapshot({ content: new Uint8Array() })
    );
    await service.putDocument(
        testId("doc"),
        request,
        await toHashedSnapshot({ content: new Uint8Array([0, 255, 13, 10]) })
    );
    await service.putDocument(testId("doc"), request);

    assert.deepEqual(bodies, [
        [true, new Uint8Array()],
        [true, new Uint8Array([0, 255, 13, 10])],
        [false, null]
    ]);
});

test("paused sync sends no requests, while connection checks still work", async (): Promise<void> => {
    let requests = 0;

    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        async () => {
            requests++;
            return Response.json(requests === 1 ? validConfig : emptySnapshot);
        }
    );

    await assert.rejects(service.getVaultSnapshot(), SyncResetError);
    assert.equal(requests, 0);
    assert.equal((await service.checkConnection()).isSuccessful, true);
    assert.equal(requests, 1);

    service.session = new AbortController().signal;

    assert.equal((await service.getVaultSnapshot())?.headEventId, 0);
    assert.equal(requests, 2);
});

test("configuration shares one validated request, retries failures, and fences reset", async () => {
    let calls = 0;

    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        async () => {
            if (++calls === 1) {
                throw new Error("offline");
            }

            return Response.json(validConfig);
        }
    );

    service.session = new AbortController().signal;
    await assert.rejects(service.getConfig(), /offline/);

    const [a, b] = await Promise.all([
        service.getConfig(),
        service.getConfig()
    ]);

    assert.equal(a, b);
    assert.equal(calls, 2);

    await service.getConfig();
    assert.equal(calls, 2);
});

test("a fresh connection test leaves the failed session result available until retry", async () => {
    let requests = 0;
    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        async () => {
            if (++requests === 1) {
                throw new Error("offline");
            }

            return Response.json(validConfig);
        }
    );
    service.session = new AbortController().signal;
    await assert.rejects(service.getConfig(), /offline/u);

    const probe = await service.checkConnection();
    const failed = await service.checkConnection({ useSession: true });

    assert.equal(probe.isSuccessful, true);
    assert.equal(failed.isSuccessful, false);
    assert.equal(failed.error.action, "checkConnection");
    assert.equal(requests, 2);

    await service.getConfig();
    const retried = await service.checkConnection({ useSession: true });

    assert.equal(retried.isSuccessful, true);
    assert.equal(requests, 3);
});

test("malformed config fields report a protocol failure", async () => {
    for (const config of [
        null,
        {},
        { ...validConfig, cursorHeartbeatMs: undefined },
        { ...validConfig, cursorHeartbeatMs: 0 },
        { ...validConfig, serverVersion: undefined },
        { ...validConfig, serverVersion: "   " },
        { ...validConfig, mergeableFileExtensions: undefined },
        { ...validConfig, mergeableFileExtensions: "md" },
        { ...validConfig, mergeableFileExtensions: ["md", 1] },
        { ...validConfig, isAuthenticated: "true" }
    ]) {
        const service = new SyncService(
            parseDeviceId("device"),
            getSettings,
            async () => Response.json(config)
        );

        const result = await service.checkConnection();

        assert.equal(result.isSuccessful, false);
        assert.deepEqual(result.error, {
            kind: "protocol",
            action: "checkServer",
            retry: "automatic"
        });
    }
});

test("connection checks are independent and validate authentication and version", async () => {
    let response = validConfig;
    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        async () => Response.json(response)
    );
    service.session = new AbortController().signal;

    const cached = await service.getConfig();
    response = { ...validConfig, isAuthenticated: false };

    const denied = await service.checkConnection();

    assert.equal(denied.isSuccessful, false);
    assert.deepEqual(denied.error, {
        kind: "authentication",
        action: "checkCredentials",
        retry: "manual"
    });

    response = {
        ...validConfig,
        supportedApiVersion: SUPPORTED_API_VERSION + 1
    };

    const mismatch = await service.checkConnection();

    assert.equal(mismatch.isSuccessful, false);
    assert.deepEqual(mismatch.error, {
        kind: "protocol",
        action: "matchVersions",
        retry: "manual",
        versions: {
            client: SUPPORTED_API_VERSION,
            server: SUPPORTED_API_VERSION + 1
        }
    });
    assert.equal(await service.getConfig(), cached);

    service.resetConfig();

    await assert.rejects(service.getConfig(), {
        message: `Unsupported API version. The server uses v${response.supportedApiVersion} and this client requires v${SUPPORTED_API_VERSION}. Use matching builds.`
    });

    response = validConfig;
    assert.deepEqual(await service.getConfig(), validConfig);
});

for (const fail of [false, true]) {
    test(`resetConfig fences a late ${fail ? "failed" : "successful"} configuration request`, async () => {
        const first = Promise.withResolvers<Response>();
        let calls = 0;
        const service = new SyncService(
            parseDeviceId("device"),
            getSettings,
            async () =>
                ++calls === 1 ? first.promise : Response.json(validConfig)
        );

        service.session = new AbortController().signal;

        const old = service.getConfig();
        service.resetConfig();

        const current = await service.getConfig();

        if (fail) {
            first.reject(new Error("old request"));
            await assert.rejects(old, /old request/);
        } else {
            first.resolve(
                Response.json({
                    ...validConfig,
                    mergeableFileExtensions: ["txt"]
                })
            );

            await old;
        }

        assert.equal(await service.getConfig(), current);
        assert.equal(calls, 2);
    });
}

test("pause aborts requests via AbortSignal and resumes cleanly", async (): Promise<void> => {
    const signals: AbortSignal[] = [];

    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        async (_input, { signal }) => {
            signals.push(signal);

            if (signals.length === 1) {
                return new Promise<Response>((_, reject) => {
                    signal.addEventListener(
                        "abort",
                        () => {
                            reject(
                                new Error("Request aborted", {
                                    cause: signal.reason
                                })
                            );
                        },
                        { once: true }
                    );
                });
            }

            return Response.json(emptySnapshot);
        }
    );

    const session = new AbortController();
    service.session = session.signal;

    const first = service.getVaultSnapshot();
    session.abort(new SyncResetError());

    await assert.rejects(first, SyncResetError);
    assert.equal(signals[0]?.aborted, true);

    service.session = new AbortController().signal;

    const second = await service.getVaultSnapshot();

    assert.equal(second?.headEventId, 0);
    assert.equal(signals[1]?.aborted, false);
});

test("getVaultSnapshot sends If-None-Match and returns undefined on 304 Not Modified", async (): Promise<void> => {
    const seenHeaders: (string | null)[] = [];

    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        async (input, init) => {
            const headers = new Headers(init.headers);
            const header = headers.get("If-None-Match");
            const url = new URL(input);

            assert.equal(url.pathname, "/vaults/test/vault-snapshot");
            assert.deepEqual(
                [...headers.keys()],
                header === null
                    ? ["authorization"]
                    : ["authorization", "if-none-match"]
            );
            assert.equal(
                url.searchParams.get("baseStateTag"),
                header === null ? null : "2:tag"
            );

            seenHeaders.push(header);

            if (header === '"2:tag"') {
                return new Response(null, {
                    status: 304,
                    headers: { ETag: '"2:tag"' }
                });
            }

            return Response.json({
                headEventId: 2,
                stateTag: "2:tag",
                documents: []
            });
        }
    );

    service.session = new AbortController().signal;

    const full = await service.getVaultSnapshot();
    assert.equal(full?.stateTag, "2:tag");

    const unchanged = await service.getVaultSnapshot(parseStateTag("2:tag"));

    assert.equal(unchanged, undefined);
    assert.deepEqual(seenHeaders, [null, '"2:tag"']);
});

test("content reads use the original checkpoint and retry after history reset", async () => {
    const version = {
        documentId: testId("doc"),
        vaultUpdateId: parseVaultUpdateId(2),
        stateTag: parseStateTag("4:original"),
        contentHash: parseContentHash(
            createHash("sha256").update("unavailable").digest("hex")
        )
    };

    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        async (input) => {
            const url = new URL(input);

            assert.equal(
                url.pathname,
                `/vaults/test/documents/${testId("doc")}/versions/2/content`
            );
            assert.equal(
                url.searchParams.get("baseStateTag"),
                version.stateTag
            );

            return Response.json(
                { errorType: "HistoryReset" },
                { status: 409 }
            );
        }
    );

    service.session = new AbortController().signal;

    await assert.rejects(service.getDocumentVersionContent(version), {
        failure: {
            kind: "conflict",
            action: "rescan",
            retry: "automatic",
            status: 409
        }
    });
});

test("HTTP failures identify the recovery action and retry policy", async () => {
    const cases = [
        [401, "authentication", "checkCredentials", "manual"],
        [403, "authentication", "checkCredentials", "manual"],
        [400, "protocol", "checkServer", "manual"],
        [507, "storage", "freeServerSpace", "automatic"],
        [503, "connectivity", "checkConnection", "automatic"]
    ] as const;

    for (const [status, kind, action, retry] of cases) {
        const service = new SyncService(
            parseDeviceId("device"),
            getSettings,
            async () => new Response("nope", { status })
        );
        service.session = new AbortController().signal;

        await assert.rejects(service.getVaultSnapshot(), {
            name: "SyncError",
            failure: { kind, action, retry, status }
        });
    }
});

test("connection checks use GET /config even when paused", async () => {
    const service = new SyncService(
        parseDeviceId("device"),
        () => ({
            ...getSettings(),
            remoteUri: "https://example.com/sync/",
            vaultName: "team/a ?"
        }),
        fetchTransport(async (input, init) => {
            assert.equal(
                input,
                "https://example.com/sync/vaults/team%2Fa%20%3F/config"
            );
            assert.equal(init?.method, "GET");
            assert.equal(init.body, undefined);

            return Response.json(validConfig);
        })
    );

    assert.equal((await service.checkConnection()).isSuccessful, true);
});

test("browser fetch uses its global receiver", async (t) => {
    t.mock.method(globalThis, "fetch", async function (this: unknown) {
        assert.equal(this, globalThis);
        return Promise.resolve(Response.json(validConfig));
    });

    const service = new SyncService(parseDeviceId("device"), getSettings);
    assert.equal((await service.checkConnection()).isSuccessful, true);
});

test("headers, body, deadline and session pause resolve in every legal order", async () => {
    const outcomes = [
        [200, JSON.stringify(emptySnapshot), undefined],
        [200, "{", "checkServer"],
        [401, "unauthorized", "checkCredentials"],
        [403, "forbidden", "checkCredentials"],
        [400, "invalid", "checkServer"],
        [404, "missing", "checkServer"],
        [408, "timeout", "checkConnection"],
        [429, "rate limited", "checkConnection"],
        [503, "unavailable", "checkConnection"]
    ] as const;

    // Insert both independent cancellation events into the three positions
    // before headers, between headers and body, or after the body completes.
    const orders: string[][] = [];

    for (const [first, second] of [
        ["timeout", "pause"],
        ["pause", "timeout"]
    ] as const) {
        for (let i = 0; i <= 2; i++) {
            for (let j = i; j <= 2; j++) {
                const order = ["headers", "body"];
                order.splice(i, 0, first);
                order.splice(j + 1, 0, second);
                orders.push(order);
            }
        }
    }

    assert.equal(new Set(orders.map((order) => order.join(" "))).size, 12);

    for (const [status, raw, action] of outcomes) {
        for (const order of orders) {
            const label = JSON.stringify({ status, raw, order });
            const timeout = new AbortController();
            const headers = Promise.withResolvers<Response>();
            const stream =
                Promise.withResolvers<
                    ReadableStreamDefaultController<Uint8Array>
                >();
            const response = new Response(
                new ReadableStream<Uint8Array>({
                    start(controller): void {
                        stream.resolve(controller);
                    }
                }),
                { status }
            );

            const service = new SyncService(
                parseDeviceId("device"),
                getSettings,
                async () => headers.promise,
                {
                    ...systemClock,
                    timeoutSignal: (): AbortSignal => timeout.signal
                }
            );

            const session = new AbortController();
            service.session = session.signal;

            const result = service
                .getVaultSnapshot()
                .catch((error: unknown) => error);

            for (const event of order) {
                if (event === "pause") {
                    session.abort(new SyncResetError());
                }

                if (event === "timeout") {
                    timeout.abort(new DOMException("deadline", "TimeoutError"));
                }

                if (event === "headers") {
                    headers.resolve(response);
                }

                if (event === "body") {
                    const body = await stream.promise;
                    body.enqueue(new TextEncoder().encode(raw));
                    body.close();
                }

                await nextTurn();
            }

            const completed = await result;
            const firstTerminal = order.find((event) => event !== "headers");

            if (firstTerminal === "pause") {
                assert.ok(completed instanceof SyncResetError, label);
            } else if (firstTerminal === "timeout") {
                assert.equal(completed, timeout.signal.reason, label);
            } else if (action) {
                assert.ok(completed instanceof SyncError, label);
                assert.equal(completed.failure.action, action, label);

                if (status !== 200) {
                    assert.ok("status" in completed.failure, label);
                    assert.equal(completed.failure.status, status, label);
                    assert.equal(
                        completed.message,
                        `HTTP ${status}: ${raw}`,
                        label
                    );
                }
            } else {
                assert.deepEqual(completed, emptySnapshot, label);
            }
        }
    }
});

test("a multipart upload preserves UTF-8 metadata, binary content and the digest", async () => {
    const bytes = new Uint8Array(65537).fill(255);
    const request = {
        path: parseRelativePath("été.md"),
        requestId: parseRequestId(crypto.randomUUID()),
        baseStateTag: parseStateTag("0:empty"),
        parentVersionId: null
    };

    const client = new SyncService(
        parseDeviceId("device"),
        getSettings,
        fetchTransport(async (_, options) => {
            assert.ok(options?.body instanceof FormData);

            const form = options.body;
            const metadata = form.get("metadata");
            const file = form.get("file");

            assert.ok(typeof metadata === "string");
            assert.deepEqual(JSON.parse(metadata), {
                ...request,
                deviceId: "device"
            });
            assert.ok(file instanceof File);
            assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
            assert.equal(
                form.get("sha256"),
                Buffer.from(
                    await crypto.subtle.digest("SHA-256", bytes)
                ).toString("hex")
            );

            return Response.json({ type: "Conflict", headEventId: 1 });
        })
    );

    client.session = new AbortController().signal;
    await client.putDocument(
        testId("doc"),
        request,
        await toHashedSnapshot({ content: bytes })
    );
});

test("stops a historical merge download at the byte limit without requiring Content-Length", async () => {
    let cancelled = false;
    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        fetchTransport(
            async () =>
                new Response(
                    new ReadableStream({
                        pull(controller): void {
                            controller.enqueue(new Uint8Array(8192));
                        },

                        cancel(): void {
                            cancelled = true;
                        }
                    })
                )
        )
    );

    service.session = new AbortController().signal;

    await assert.rejects(
        service.getDocumentVersionContent(
            {
                documentId: testId("id"),
                vaultUpdateId: parseVaultUpdateId(1),
                stateTag: parseStateTag("1:test"),
                contentHash: parseContentHash(
                    createHash("sha256").update("oversized").digest("hex")
                )
            },
            { limit: 65536 }
        ),
        ContentLimitExceeded
    );
    assert.equal(cancelled, true);
});

test("fetch reports cumulative download bytes for both buffered and streaming reads", async () => {
    const snapshots: number[] = [];
    const service = new SyncService(
        parseDeviceId("test"),
        getSettings,
        fetchTransport(
            async () =>
                new Response(
                    new ReadableStream<Uint8Array>({
                        start(controller): void {
                            controller.enqueue(Uint8Array.of(1, 2));
                            controller.enqueue(Uint8Array.of(3));
                            controller.close();
                        }
                    })
                )
        )
    );
    service.session = new AbortController().signal;
    const version = {
        documentId: testId("d"),
        vaultUpdateId: parseVaultUpdateId(3),
        stateTag: parseStateTag("3:head"),
        contentHash: parseContentHash(
            createHash("sha256")
                .update(Uint8Array.of(1, 2, 3))
                .digest("hex")
        )
    };

    const received = await service.getDocumentVersionContent(version, {
        onProgress: (count) => {
            snapshots.push(count);
        }
    });
    await service.streamDocument(
        version,
        () => undefined,
        undefined,
        (count) => {
            snapshots.push(count);
        }
    );

    assert.deepEqual(snapshots, [2, 3, 2, 3]);
    assert.deepEqual(received, Uint8Array.of(1, 2, 3));
});

test("only advancing stream progress renews the inactivity deadline", async () => {
    const timers = new Set<() => void>();
    const service = new SyncService(
        parseDeviceId("device"),
        getSettings,
        async (_url, { signal, onProgress }) => {
            assert.ok(onProgress);
            const [initial] = timers;
            assert.ok(initial);

            onProgress(10);

            const [renewed] = timers;
            assert.ok(renewed);
            assert.notEqual(initial, renewed);
            assert.equal(timers.size, 1);
            assert.equal(signal.aborted, false);

            onProgress(10);
            onProgress(5);

            assert.ok(timers.has(renewed));
            renewed();
            assert.ok(signal.aborted);
            return new Response();
        },
        {
            ...systemClock,
            after: (ms, callback) => {
                assert.equal(ms, 30 * 60_000);

                const timer = (): void => {
                    callback();
                };

                timers.add(timer);

                return (): void => {
                    timers.delete(timer);
                };
            }
        }
    );
    service.session = new AbortController().signal;

    await assert.rejects(
        service.streamDocument(
            {
                documentId: testId("d"),
                vaultUpdateId: parseVaultUpdateId(1),
                stateTag: parseStateTag("1:head"),
                contentHash: parseContentHash("a".repeat(64))
            },
            () => undefined
        ),
        { name: "TimeoutError" }
    );

    assert.equal(timers.size, 0);
});
