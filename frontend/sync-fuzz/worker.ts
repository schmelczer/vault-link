import { isAsyncBoundary } from "./schedule.ts";

// Each actor runs the production bundle and CLI adapters in a killable Node process.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { SyncClient as Client } from "sync-client";
import type { DocumentUpdateResponse } from "../../frontend/sync-client/src/services/types/DocumentUpdateResponse.ts";
import {
    errorOf,
    type CapturedWrite,
    type Diagnostics,
    type Fault,
    type WorkerCommand,
    type WorkerReply
} from "./types.ts";

import { setTimeout as sleep } from "node:timers/promises";
import { Latency, OrderedDelivery, type Channel } from "./latency.ts";
import { LogicalClock } from "./clock.ts";

let clock: LogicalClock | undefined;

const req = createRequire(
    new URL("../../frontend/local-client-cli/package.json", import.meta.url)
);

// The private worker allocates stable document, request and staging UUIDs.
// Keep the server credentials and all production processes on their normal RNG.
const identitySeed = process.env.SYNC_FUZZ_ID_SEED;

if (identitySeed) {
    let ordinal = 0;

    const nextId = () => {
        const id = createHash("sha256")
            .update(identitySeed + "/" + ordinal++)
            .digest()
            .subarray(0, 16);
        id[6] = (id.readUInt8(6) & 15) | 64;
        id[8] = (id.readUInt8(8) & 63) | 128;

        const hex = id.toString("hex");

        return [
            hex.slice(0, 8),
            hex.slice(8, 12),
            hex.slice(12, 16),
            hex.slice(16, 20),
            hex.slice(20)
        ].join("-");
    };

    req("node:crypto").randomUUID = nextId;
    Object.assign(globalThis.crypto, { randomUUID: nextId });
}

const compiled = existsSync(
    new URL(
        "../../frontend/sync-client/node/node-filesystem.cjs",
        import.meta.url
    )
);

if (!compiled) {
    req("tsx/cjs");
}

const adapterExtension = compiled ? ".cjs" : ".ts";
const { SyncClient }: typeof import("sync-client") = req("sync-client");

const {
    NodeFileSystemOperations
}: typeof import("../../frontend/sync-client/node/node-filesystem.ts") = req(
    "../sync-client/node/node-filesystem" + adapterExtension
);

const {
    ClientPersistence
}: typeof import("../../frontend/sync-client/node/client-persistence.ts") = req(
    "../sync-client/node/client-persistence" + adapterExtension
);

let client: Client | undefined,
    startup: Promise<void> | undefined,
    online = true,
    socket: Socket | undefined;

function activeClient(): Client {
    assert(client, "client has not started");
    return client;
}

let connection = new AbortController();
let validToken: string;
const failures: string[] = [];

function reportStartupFailure(cause: unknown) {
    const message = errorOf(cause).message;
    failures.push(message);
    send({ violation: "client startup failed: " + message });
}

const rules: {
    tag: string;
    matcher: RegExp;
    nth: number;
    effect: Fault;
    scheduled: boolean;
}[] = [];

const deferred = new Map<string, () => void>();
const counts = new Map<string, number>();

const send = (message: WorkerReply) => {
    assert(process.send);

    process.send(message);
};

let latency: Latency | undefined;
const watcher = new OrderedDelivery();

function transit(channel: Channel, signal?: AbortSignal): Promise<void> {
    const delay = latency!.next(channel);
    send({ delay });

    return sleep(delay.ms, undefined, { signal });
}

function reportDeliveryFailure(cause: unknown) {
    send({ violation: "delayed delivery failed: " + errorOf(cause).message });
}

function point(
    label: string,
    observation?: () => string,
    onDelivery?: (tag: string) => void,
    requestId?: string
) {
    counts.set(label, (counts.get(label) || 0) + 1);
    const i = rules.findIndex((r) => r.matcher.test(label));

    const rule = rules[i];
    if (!rule || --rule.nth > 0) {
        return;
    }

    const { effect, tag, scheduled } = rule;
    rules.splice(i, 1);

    if (scheduled) {
        onDelivery?.(tag);
    }

    send({
        hit: tag,
        label,
        ...(scheduled && observation && { observed: observation() }),
        ...(requestId !== undefined && { requestId })
    });

    if (effect === "hold") {
        // The extra pipe releases synchronous native probes as well as async I/O.
        assert.equal(readSync(4, Buffer.alloc(1), 0, 1, null), 1);
        return;
    }

    if (effect === "defer") {
        const wait = Promise.withResolvers<void>();
        deferred.set(tag, wait.resolve);

        return wait.promise;
    } else if (typeof effect === "object" && "error" in effect) {
        throw Object.assign(
            new Error("injected " + effect.error + " at " + label),
            { code: effect.error }
        );
    } else {
        return effect;
    }
}

function instrument<T extends object>(object: T, kind: string): T {
    return new Proxy(object, {
        get(target, key) {
            const method: unknown = Reflect.get(target, key);
            if (typeof method !== "function") {
                return method;
            }

            return async (...args: unknown[]) => {
                const label = [
                    kind,
                    key,
                    typeof args[0] === "string" ? args[0] : ""
                ]
                    .join(" ")
                    .trimEnd();

                await point("before " + label);

                const result = await method.apply(target, args);
                await point("after " + label);

                return result;
            };
        }
    });
}

const transport: typeof fetch = async (url, options = {}) => {
    const { pathname } = new URL(url instanceof Request ? url.url : url);
    const prefix = "/vaults/test/";
    assert(pathname.startsWith(prefix), "unexpected vault URL");

    const path = pathname.slice(prefix.length);

    const label = "http " + options.method + " " + path;
    let put: CapturedWrite | undefined;

    // Capture the connection at dispatch so reconnecting cannot revive an old request.
    const signal = AbortSignal.any(
        options.signal
            ? [options.signal, connection.signal]
            : [connection.signal]
    );

    if (options.method === "PUT") {
        assert(options.body instanceof FormData);

        const metadata = options.body.get("metadata");
        const file = options.body.get("file");

        assert(typeof metadata === "string");
        assert(file === null || file instanceof File);

        put = {
            ...JSON.parse(metadata),
            ...(file && {
                content: Buffer.from(await file.arrayBuffer()).toString(
                    "base64"
                )
            })
        };
    }

    const observed = (phase: string) => {
        if (!put) {
            return phase + " " + label;
        }

        const { path, parentVersionId, content } = put;
        const digest = createHash("sha256")
            .update(JSON.stringify([path, parentVersionId, content]))
            .digest("hex");

        return phase + " " + label + " " + digest;
    };

    const before = await point(
        "before " + label,
        () => observed("before"),
        undefined,
        put?.requestId
    );

    if (!online) {
        throw Error("partition");
    }

    if (latency) {
        await transit("http-out", signal);
    }

    const reply = (effect: Extract<Fault, { status: number }>) =>
        new Response(effect.body || null, {
            status: effect.status,
            ...(effect.headers && { headers: effect.headers })
        });

    async function receive(response: Response) {
        if (latency) {
            await transit("http-in", signal);
        }

        signal.throwIfAborted();
        return response;
    }

    if (typeof before === "object" && "status" in before) {
        return receive(reply(before));
    }

    const request = () =>
        fetch(url, {
            ...options,
            signal
        });

    let replyType: string | undefined;

    async function observeRequest(duplicate = false) {
        const res = await request();

        if (put) {
            const match = /^documents\/([^/]+)$/.exec(path);
            assert(match?.[1]);

            const documentId = match[1];
            const ack: DocumentUpdateResponse | undefined = res.ok
                ? await res.clone().json()
                : undefined;

            if (!duplicate) {
                replyType = ack?.type;
            }

            if (ack && ack.type !== "Conflict") {
                send({ documentId, request: put, ack });
            } else {
                send({
                    documentId,
                    request: put,
                    status: res.status,
                    ...(ack && { conflictHead: ack.headEventId })
                });
            }
        }

        return res;
    }

    let delivered: string | undefined;

    const delivery = await point(
        "deliver " + label,
        () => observed("deliver"),
        (tag) => {
            delivered = tag;
        },
        put?.requestId
    );

    let res: Response;

    try {
        if (typeof delivery === "object" && "status" in delivery) {
            return receive(reply(delivery));
        }

        res = await observeRequest();

        if (before === "duplicate") {
            await (await observeRequest(true)).arrayBuffer();
        }
    } finally {
        if (delivered) {
            send({ delivered });
        }
    }

    const aborted = () => {
        point("abort " + label);
    };

    signal.addEventListener("abort", aborted, { once: true });

    try {
        const after = await point(
            "after " + label + " " + res.status,
            () =>
                observed("after") +
                " " +
                res.status +
                (replyType ? " " + replyType : ""),
            undefined,
            put?.requestId
        );

        return await receive(
            typeof after === "object" && "status" in after ? reply(after) : res
        );
    } finally {
        signal.removeEventListener("abort", aborted);
    }
};

class Socket extends WebSocket {
    private readonly outgoing = new OrderedDelivery();
    private readonly incoming = new OrderedDelivery();

    constructor(...args: ConstructorParameters<typeof WebSocket>) {
        if (!online) {
            throw Error("partition");
        }

        point("before ws connect");
        super(...args);
        socket = this;

        this.addEventListener("message", (event) => {
            if (!this.onmessage) {
                return;
            }

            const label = "before ws receive " + JSON.parse(event.data).type;

            if (latency) {
                event.stopImmediatePropagation();

                void this.incoming
                    .enqueue(transit("ws-in"), async () => {
                        const effect = await point(label);

                        if (
                            this.readyState !== WebSocket.OPEN ||
                            effect === "drop"
                        ) {
                            return;
                        }

                        this.onmessage?.(event);

                        if (effect === "duplicate") {
                            this.onmessage?.(event);
                        }
                    })
                    .catch(reportDeliveryFailure);

                return;
            }

            const effect = point(label);
            if (effect instanceof Promise) {
                event.stopImmediatePropagation();
                void effect.then(() => this.onmessage?.(event));
            }

            if (effect === "drop") {
                event.stopImmediatePropagation();
            }

            if (effect === "duplicate") {
                this.onmessage?.(event);
            }
        });
    }

    override send(data: Parameters<WebSocket["send"]>[0]) {
        assert(typeof data === "string");

        const effect = point("before ws send " + JSON.parse(data).type);

        if (latency) {
            void this.outgoing
                .enqueue(transit("ws-out"), async () => {
                    const action = await effect;

                    if (
                        this.readyState !== WebSocket.OPEN ||
                        action === "drop"
                    ) {
                        return;
                    }

                    super.send(data);

                    if (action === "duplicate") {
                        super.send(data);
                    }
                })
                .catch(reportDeliveryFailure);

            return;
        }

        if (effect instanceof Promise) {
            void effect.then(() => {
                if (this.readyState === WebSocket.OPEN) {
                    super.send(data);
                }
            });

            return;
        }

        if (effect !== "drop") {
            super.send(data);
        }

        if (effect === "duplicate") {
            super.send(data);
        }
    }
}

function arm(
    tag: string,
    pattern: string,
    effect: Fault,
    nth: number,
    scheduled = false
) {
    const escape = (s: string) => s.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");

    rules.push({
        tag,
        matcher: new RegExp(
            "^" + pattern.split("*").map(escape).join(".*") + "$",
            "su"
        ),
        effect,
        nth,
        scheduled
    });
}

async function command(cmd: WorkerCommand): Promise<void | Diagnostics> {
    const [op, a, b] = cmd;

    if (
        ["idle", "notify", "settings", "reset", "cursor", "close"].includes(op)
    ) {
        await startup;
    }

    switch (op) {
        case "arm": {
            const [, tag, pattern, effect, nth] = cmd;
            arm(tag, pattern, effect, nth);
            break;
        }

        case "gates":
            for (const [tag, pattern] of a) {
                const asyncPoint = isAsyncBoundary(pattern);
                arm(tag, pattern, asyncPoint ? "defer" : "hold", 1, true);
            }
            break;

        case "freeze":
            assert(
                !startup && !clock,
                "freeze the clock before starting the actor"
            );
            clock = new LogicalClock((label) => {
                const effect = point(label);
                return effect instanceof Promise ? effect : undefined;
            });
            break;

        case "tick":
            assert(clock, "tick needs a frozen clock");
            await clock.tick(a);
            break;

        case "start": {
            const [, root, metadata, base, token] = cmd;
            assert(!startup);

            validToken = token;

            if (cmd[5] === "wan") {
                latency = new Latency(identitySeed ?? "standalone");
            }

            let writing: string | undefined;
            const disk = new NodeFileSystemOperations(root, {
                checkpoint(label) {
                    if (label.startsWith("native:staging:")) {
                        writing = label.slice("native:staging:".length);
                    }

                    point(label);
                },

                write(fd, data) {
                    const label = "native:partial:" + writing;
                    if (!rules.some((rule) => rule.matcher.test(label))) {
                        return writeFileSync(fd, data);
                    }

                    const raw =
                        typeof data === "string"
                            ? Buffer.from(data)
                            : Buffer.from(
                                  data.buffer,
                                  data.byteOffset,
                                  data.byteLength
                              );

                    assert(
                        raw.length >= 2,
                        "partial write requires at least two bytes"
                    );

                    const cut = Math.floor(raw.length / 2);
                    writeFileSync(fd, raw.subarray(0, cut));
                    point(label);
                    writeFileSync(fd, raw.subarray(cut));
                }
            });
            const persistence = new ClientPersistence(metadata);

            startup = (async () => {
                // Preserve saved settings on reload. Initial configuration is
                // supplied only if the production persistence adapter is empty.
                const initial = persistence.load.bind(persistence);

                persistence.load = async () => {
                    const data = await initial();

                    return {
                        ...data,
                        settings: {
                            remoteUri: base,
                            token,
                            vaultName: "test",
                            isSyncEnabled: true,
                            networkRetryIntervalMs: 120,
                            webSocketRetryIntervalMs: 120,
                            ...data?.settings
                        }
                    };
                };

                client = await SyncClient.create({
                    fs: instrument(disk, "fs"),
                    persistence: instrument(persistence, "metadata"),
                    fetch: transport,
                    webSocket: Socket,
                    ...(clock && { clock })
                });

                client.start().catch(reportStartupFailure);
            })();

            startup.catch(reportStartupFailure);
            break;
        }

        case "idle":
            assert(client, "client has not started");
            await watcher.drained;
            await client.waitUntilFinished();
            break;

        case "notify":
            {
                const notify = async () => {
                    await point("before watcher notify " + a);

                    await activeClient().syncLocallyUpdatedFile({
                        relativePath: a,
                        ...(b !== undefined && { oldPath: b })
                    });
                };

                if (latency) {
                    void watcher
                        .enqueue(transit("watcher"), notify)
                        .catch(reportDeliveryFailure);
                } else {
                    await notify();
                }
            }
            break;

        case "settings": {
            const { credential, ...settings } = a;

            await activeClient().setSettings({
                ...settings,
                ...(credential && {
                    token:
                        credential === "valid"
                            ? validToken
                            : "invalid-fuzz-credential"
                })
            });
            break;
        }

        case "reset":
            await activeClient().reset();
            break;

        case "cursor":
            await activeClient().updateLocalCursors(a);
            break;

        case "message":
            assert(socket?.onmessage);
            socket.dispatchEvent(
                new MessageEvent("message", { data: JSON.stringify(a) })
            );
            break;

        case "network":
            online = a;
            if (!online) {
                connection.abort();
                socket?.close();
            } else if (connection.signal.aborted) {
                connection = new AbortController();
            }
            break;

        case "close":
            await watcher.drained;
            await client?.destroy();
            break;

        case "continue":
            assert(deferred.has(a));
            deferred.get(a)!();
            deferred.delete(a);
            break;

        case "disconnect": {
            assert(socket);

            const current = socket;

            if (current.readyState !== WebSocket.CLOSED) {
                const closed = new Promise<void>((done) =>
                    current.addEventListener("close", () => done(), {
                        once: true
                    })
                );

                current.close();
                await closed;
            }
            break;
        }

        case "observe":
            counts.clear();
            break;

        case "diagnose":
            return { failures, counts: Object.fromEntries(counts) };

        default:
            throw Error("unknown worker operation " + op);
    }
}

process.on("disconnect", () => process.exit(0));

process.on(
    "message",
    async ({ id, cmd }: { id: number; cmd: WorkerCommand }) => {
        try {
            send({ id, result: await command(cmd) });
        } catch (e) {
            send({ id, error: errorOf(e).stack ?? String(e) });
        }
    }
);
