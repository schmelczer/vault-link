import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Downloads } from "./delivery.ts";
import type { createFaults } from "./faults.ts";
import { digest } from "./oracle.ts";
import type { HttpTransport } from "sync-client/host";
import type { DocumentUpdateResponse } from "../sync-client/src/services/types/DocumentUpdateResponse.ts";
import { setTimeout as sleep } from "node:timers/promises";
import {
    errorOf,
    type CapturedWrite,
    type Fault,
    type WorkerReply
} from "./types.ts";
import { type Latency, OrderedDelivery, type Channel } from "./latency.ts";

export function createNetwork(
    transport: HttpTransport,
    send: (message: WorkerReply) => void,
    point: ReturnType<typeof createFaults>["point"]
) {
    const state: {
        transport: HttpTransport;
        latency?: Latency;
        chunkBytes: number | undefined;
    } = { transport, chunkBytes: undefined };
    let online = true;
    let connection = new AbortController();
    let socket: Socket | undefined;

    const watcher = new OrderedDelivery();

    function transit(channel: Channel, signal?: AbortSignal): Promise<void> {
        const delay = state.latency!.next(channel);
        send({ delay });

        return sleep(delay.ms, undefined, { signal });
    }

    function reportDeliveryFailure(cause: unknown) {
        send({
            violation: "delayed delivery failed: " + errorOf(cause).message
        });
    }

    async function notifyWatcher(notify: () => Promise<void>) {
        if (state.latency) {
            void watcher
                .enqueue(transit("watcher"), notify)
                .catch(reportDeliveryFailure);
        } else {
            await notify();
        }
    }

    const downloads = new Downloads(send);

    const instrumentedTransport: HttpTransport = async (url, options) => {
        const { pathname, searchParams } = new URL(url);
        const prefix = "/vaults/test/";
        assert(pathname.startsWith(prefix), "unexpected vault URL");

        const path = pathname.slice(prefix.length);
        const { body } = options;
        const transfer = downloads.track(
            path,
            options.consume,
            state.chunkBytes,
            searchParams.get("baseStateTag") ?? undefined,
            options.headers["If-None-Match"]?.replace(/^"|"$/gu, "")
        );
        const label = "http " + options.method + " " + path;
        let put: CapturedWrite | undefined;

        // Capture the connection at dispatch so reconnecting cannot revive an old request.
        const signal = AbortSignal.any([options.signal, connection.signal]);

        if (body) {
            const { file } = body;

            // A large IPC message can block delivery of the next synchronous
            // gate. Hash buffered bytes here independently of the client.
            put = JSON.parse(body.metadata) as CapturedWrite;

            if (file) {
                put.hash = "pump" in file ? file.hash : digest(file.content);
            }
        }

        const observed = (phase: string) => {
            if (!put) {
                return phase + " " + label;
            }

            const { path, parentVersionId, hash, restoreFrom } = put;
            const fingerprint = createHash("sha256")
                .update(
                    JSON.stringify([path, parentVersionId, hash, restoreFrom])
                )
                .digest("hex");

            return phase + " " + label + " " + fingerprint;
        };

        const documentId = path.slice("documents/".length);
        const upload = put && { documentId, request: put };
        const before = await point(
            "before " + label,
            () => observed("before"),
            undefined,
            upload
        );

        if (!online) {
            throw Error("partition");
        }

        if (state.latency) {
            await transit("http-out", signal);
        }

        const reply = (effect: Extract<Fault, { status: number }>) =>
            new Response(effect.body || null, {
                status: effect.status,
                ...(effect.headers && { headers: effect.headers })
            });

        type Reply = Awaited<ReturnType<HttpTransport>>;

        async function receive(response: Reply) {
            if (state.latency) {
                await transit("http-in", signal);
            }

            signal.throwIfAborted();
            return response;
        }

        if (typeof before === "object" && "status" in before) {
            return receive(reply(before));
        }

        let replyType: string | undefined;
        let acknowledged: string | undefined;

        async function observeRequest(duplicate = false) {
            if (upload) {
                assert(/^documents\/[^/]+$/.test(path));
                send({ sent: upload });
            }

            const res = await state.transport(url, {
                ...options,
                signal,
                consume: transfer.consume
            });

            if (put) {
                // Fetch replies are single-use. The native transport buffers the
                // JSON receipt and exposes repeatable readers.
                const ack: DocumentUpdateResponse | undefined = res.ok
                    ? await (res instanceof Response ? res.clone() : res).json()
                    : undefined;

                if (!duplicate) {
                    replyType = ack?.type;

                    if (ack && ack.type !== "Conflict") {
                        acknowledged = ack.stateTag;
                    }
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

            const status = /^documents\/([^/]+)\/upload-status$/.exec(path);
            if (res.status === 200 && status?.[1]) {
                const requestId = searchParams.get("requestId");
                const tag = searchParams.get("baseStateTag");
                assert(requestId && tag);

                const through = Number(tag.split(":")[0]);
                const result = await (
                    res instanceof Response ? res.clone() : res
                ).json();
                send({
                    statusRead: {
                        documentId: status[1],
                        requestId,
                        through,
                        result
                    }
                });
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
            upload
        );

        let res: Reply;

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
            void point("abort " + label);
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
                upload
            );

            if (typeof after === "object" && "status" in after) {
                return await receive(reply(after));
            }

            const response = await receive(res);

            // A committed but discarded reply gives the device no knowledge
            // of the checkpoint. Only count the response past the last gate.
            if (acknowledged) {
                send({ deliveredTag: acknowledged });
            }

            return transfer.delivered(response);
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

            void point("before ws connect");
            super(...args);
            // The worker dispatches later commands to the most recently opened socket.
            // eslint-disable-next-line @typescript-eslint/no-this-alias
            socket = this;

            this.addEventListener("message", (event) => {
                if (!this.onmessage) {
                    return;
                }

                const label =
                    "before ws receive " + JSON.parse(event.data).type;

                if (state.latency) {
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

            const message = JSON.parse(data);

            if (message.type === "handshake") {
                send({ sessionDevice: message.deviceId });
            }

            const effect = point("before ws send " + message.type);

            if (state.latency) {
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

    function message(data: unknown) {
        assert(socket?.onmessage);
        socket.dispatchEvent(
            new MessageEvent("message", { data: JSON.stringify(data) })
        );
    }

    function connect(connected: boolean) {
        online = connected;

        if (!online) {
            connection.abort();
            socket?.close();
        } else if (connection.signal.aborted) {
            connection = new AbortController();
        }
    }

    async function disconnect() {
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
    }

    return {
        state,
        Socket,
        watcher,
        notifyWatcher,
        instrumentedTransport,
        message,
        connect,
        disconnect
    };
}
