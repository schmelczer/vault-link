import type { DeviceId } from "../domain";
import { systemClock, type SyncClock } from "./clock";
import { SyncError, SyncResetError } from "../errors/errors";
import type { Logger } from "../tracing/logger";
import { getVaultUrl, type SyncSettings } from "../persistence/settings";
import {
    isClientMessage,
    isServerMessage,
    MAX_MESSAGE_BYTES
} from "./websocket-message";
import type { WebSocketServerMessage } from "./types/WebSocketServerMessage";
import type { WebSocketClientMessage } from "./types/WebSocketClientMessage";
import type { CursorPositionFromClient } from "./types/CursorPositionFromClient";
import type { ClientCursors } from "./types/ClientCursors";
import {
    WEBSOCKET_PING_INTERVAL_MS,
    WEBSOCKET_RECEIVE_TIMEOUT_MS
} from "../consts";
import { EventListeners } from "../utils/data-structures/event-listeners";

// The server replenishes one cursor update per 33 ms. Leave room for jitter.
const CURSOR_SEND_INTERVAL_MS = 40;

type ClientSocket = Pick<
    WebSocket,
    | "readyState"
    | "send"
    | "close"
    | "onopen"
    | "onmessage"
    | "onerror"
    | "onclose"
>;

export interface WebSocketConstructor {
    readonly OPEN: number;
    new (url: URL): ClientSocket;
}

export class WebSocketManager {
    public readonly onWebSocketStatusChanged = new EventListeners<
        [isConnected: boolean]
    >();

    public readonly onRemoteVaultUpdateReceived = new EventListeners<
        [headEventId: number]
    >();

    public readonly onRemoteCursorsUpdateReceived = new EventListeners<
        [cursors: ClientCursors[]]
    >();

    // Only a session that completed its first handshake may reconnect.
    private started = false;
    private startup: PromiseWithResolvers<undefined> | undefined;
    private ready = false;
    private cancelReceiveTimeout: (() => void) | undefined;
    private cancelPing: (() => void) | undefined;
    private cancelReconnect: (() => void) | undefined;
    private cancelCursorTimer: (() => void) | undefined;
    private queuedCursors: CursorPositionFromClient | undefined;
    private webSocket: ClientSocket | undefined;

    public constructor(
        private readonly deviceId: DeviceId,
        private readonly logger: Logger,
        private readonly getSettings: () => SyncSettings,
        private readonly WebSocketImpl: WebSocketConstructor = globalThis.WebSocket,
        private readonly clock: SyncClock = systemClock
    ) {}

    public get isWebSocketConnected(): boolean {
        return (
            this.ready && this.webSocket?.readyState === this.WebSocketImpl.OPEN
        );
    }

    public async start(signal?: AbortSignal): Promise<void> {
        if (this.started) {
            return;
        }

        if (this.startup) {
            return this.startup.promise;
        }

        signal?.throwIfAborted();

        const startup = Promise.withResolvers<undefined>();
        this.startup = startup;

        const cancel = (): void => {
            if (this.startup === startup) {
                this.stop();
            }
        };

        signal?.addEventListener("abort", cancel, { once: true });

        try {
            this.connect();
            await startup.promise;
        } finally {
            signal?.removeEventListener("abort", cancel);
        }
    }

    public stop(): void {
        this.started = false;
        this.startup?.reject(new SyncResetError());
        this.startup = undefined;

        this.cancelReconnect?.();
        this.cancelReconnect = undefined;
        this.closeSocket();
    }

    public updateLocalCursors(cursorPositions: CursorPositionFromClient): void {
        if (!this.isWebSocketConnected || !this.webSocket) {
            this.logger.warn(
                "WebSocket is not connected, cannot send cursor positions"
            );

            return;
        }

        // Send the first update immediately. During a drag or a burst of
        // changes only the most recent selection needs to cross the wire.
        if (this.cancelCursorTimer) {
            this.queuedCursors = cursorPositions;
            return;
        }

        this.cancelCursorTimer = this.clock.after(
            CURSOR_SEND_INTERVAL_MS,
            () => {
                this.cancelCursorTimer = undefined;
                const latest = this.queuedCursors;
                this.queuedCursors = undefined;

                if (latest) {
                    this.updateLocalCursors(latest);
                }
            },
            true
        );

        try {
            this.send(this.webSocket, {
                type: "cursorPositions",
                ...cursorPositions
            });
            this.logger.debug(
                `Sent cursors for ${cursorPositions.documentsWithCursors.length} documents`
            );
        } catch (error) {
            this.logger.warn(
                `Failed to send cursor positions: ${String(error)}`
            );
        }
    }

    public rescheduleReconnect(): void {
        if (this.cancelReconnect) {
            this.scheduleReconnect();
        }
    }

    private send(socket: ClientSocket, message: WebSocketClientMessage): void {
        const text = JSON.stringify(message);

        if (
            !isClientMessage(message) ||
            new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES
        ) {
            throw SyncError.protocol("Invalid WebSocket message", "manual");
        }

        socket.send(text);
    }

    private resetReceiveDeadline(socket: ClientSocket): void {
        this.cancelReceiveTimeout?.();

        this.cancelReceiveTimeout = this.clock.after(
            WEBSOCKET_RECEIVE_TIMEOUT_MS,
            () => {
                this.fail(socket, "WebSocket receive deadline expired");
            },
            true
        );
    }

    private startPing(socket: ClientSocket): void {
        this.cancelPing?.();

        this.cancelPing = this.clock.every(
            WEBSOCKET_PING_INTERVAL_MS,
            () => {
                if (
                    this.webSocket !== socket ||
                    socket.readyState !== this.WebSocketImpl.OPEN
                ) {
                    return;
                }

                try {
                    this.send(socket, { type: "ping" });
                } catch (error) {
                    this.fail(
                        socket,
                        `WebSocket ping failed: ${String(error)}`,
                        error
                    );
                }
            },
            true
        );
    }

    private closeSocket(): void {
        this.cancelCursorTimer?.();
        this.cancelCursorTimer = undefined;
        this.queuedCursors = undefined;

        this.cancelReceiveTimeout?.();
        this.cancelPing?.();
        this.cancelReceiveTimeout = undefined;
        this.cancelPing = undefined;

        const socket = this.webSocket;
        if (!socket) {
            return;
        }

        this.ready = false;
        this.webSocket = undefined;
        socket.onopen = null;
        socket.onclose = null;
        socket.onmessage = null;

        socket.onerror = (): void => {
            /* Retired transports may still emit errors. */
        };

        this.onWebSocketStatusChanged.trigger(false);

        try {
            socket.close(1000, "WebSocket retired");
        } catch (error) {
            this.logger.warn(`Failed to close WebSocket: ${String(error)}`);
        }
    }

    private fail(
        socket: ClientSocket | undefined,
        message: string,
        cause?: unknown
    ): void {
        if (this.webSocket !== socket) {
            return;
        }

        this.logger.warn(message);

        this.startup?.reject(
            new SyncError(
                message,
                {
                    kind: "connectivity",
                    action: "checkWebSocket",
                    retry: "manual"
                },
                { cause }
            )
        );
        this.startup = undefined;

        if (socket) {
            this.closeSocket();
        } else {
            this.onWebSocketStatusChanged.trigger(false);
        }

        this.scheduleReconnect();
    }

    private scheduleReconnect(): void {
        if (!this.started) {
            return;
        }

        this.cancelReconnect?.();

        this.cancelReconnect = this.clock.after(
            this.getSettings().webSocketRetryIntervalMs,
            () => {
                this.cancelReconnect = undefined;
                this.connect();
            }
        );
    }

    private connect(): void {
        if (!this.started && !this.startup) {
            return;
        }

        this.closeSocket();

        try {
            const wsUri = new URL(getVaultUrl(this.getSettings()) + "/ws");
            wsUri.protocol = wsUri.protocol === "https:" ? "wss:" : "ws:";

            this.logger.info(`Connecting to WebSocket at ${wsUri.toString()}`);
            this.webSocket = new this.WebSocketImpl(wsUri);
        } catch (error) {
            this.fail(
                undefined,
                `Cannot initialize WebSocket: ${String(error)}`,
                error
            );

            return;
        }

        const socket = this.webSocket;
        this.resetReceiveDeadline(socket);

        socket.onerror = (): void => {
            this.fail(socket, "WebSocket transport error");
        };

        socket.onopen = (): void => {
            if (this.webSocket !== socket) {
                return;
            }

            try {
                this.send(socket, {
                    type: "handshake",
                    token: this.getSettings().token,
                    deviceId: this.deviceId
                });
                this.startPing(socket);
                this.logger.info("WebSocket handshake sent");
            } catch (error) {
                this.fail(
                    socket,
                    `WebSocket handshake failed: ${String(error)}`,
                    error
                );
            }
        };

        socket.onmessage = (event: { data: unknown }): void => {
            if (this.webSocket !== socket) {
                return;
            }

            try {
                const message: unknown = JSON.parse(String(event.data));

                // An invalid frame cannot confirm the handshake or extend the deadline.
                if (!isServerMessage(message)) {
                    return;
                }

                if (!this.ready) {
                    this.ready = true;
                    this.started = true;
                    this.startup?.resolve(undefined);
                    this.startup = undefined;
                    this.onWebSocketStatusChanged.trigger(true);
                }

                if (this.webSocket === socket) {
                    this.handleMessage(socket, message);
                }
            } catch (error) {
                this.logger.error(
                    `Error parsing WebSocket message: ${String(error)}`
                );
            }
        };

        socket.onclose = (event: Pick<CloseEvent, "code" | "reason">): void => {
            this.fail(
                socket,
                `WebSocket closed with code ${event.code} (${event.reason === "" ? "unknown reason" : event.reason})`
            );
        };
    }

    private handleMessage(
        socket: ClientSocket,
        message: WebSocketServerMessage
    ): void {
        switch (message.type) {
            case "vaultChanged":
                this.resetReceiveDeadline(socket);
                this.onRemoteVaultUpdateReceived.trigger(message.headEventId);
                break;

            case "cursorPositions":
                this.resetReceiveDeadline(socket);
                this.logger.debug(
                    `Received cursors from ${message.clients.length} clients`
                );
                this.onRemoteCursorsUpdateReceived.trigger(message.clients);
                break;

            case "pong":
                this.resetReceiveDeadline(socket);
                break;
        }
    }
}
