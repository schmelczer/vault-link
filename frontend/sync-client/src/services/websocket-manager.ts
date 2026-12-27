import { systemClock, type SyncClock } from "./clock";
import type { Logger } from "../tracing/logger";
import { getVaultUrl, type SyncSettings } from "../persistence/settings";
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

    private isStopped = true;
    private cancelReceiveTimeout: (() => void) | undefined;
    private cancelPing: (() => void) | undefined;
    private cancelReconnect: (() => void) | undefined;
    private cancelCursorTimer: (() => void) | undefined;
    private queuedCursors: CursorPositionFromClient | undefined;
    private webSocket: ClientSocket | undefined;

    public constructor(
        private readonly deviceId: string,
        private readonly logger: Logger,
        private readonly getSettings: () => SyncSettings,
        private readonly WebSocketImpl: WebSocketConstructor = globalThis.WebSocket,
        private readonly clock: SyncClock = systemClock
    ) {}

    public get isWebSocketConnected(): boolean {
        return this.webSocket?.readyState === this.WebSocketImpl.OPEN;
    }

    public start(): void {
        if (!this.isStopped) {
            return;
        }

        this.isStopped = false;
        this.connect();
    }

    public stop(): void {
        this.isStopped = true;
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
        socket.send(JSON.stringify(message));
    }

    private resetReceiveDeadline(socket: ClientSocket): void {
        this.cancelReceiveTimeout?.();

        this.cancelReceiveTimeout = this.clock.after(
            WEBSOCKET_RECEIVE_TIMEOUT_MS,
            () => {
                if (this.webSocket === socket) {
                    this.logger.warn("WebSocket receive deadline expired");
                    this.reconnect(socket);
                }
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
                    this.logger.warn(`WebSocket ping failed: ${String(error)}`);
                    this.reconnect(socket);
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

    private reconnect(socket: ClientSocket): void {
        if (this.webSocket !== socket) {
            return;
        }

        this.closeSocket();
        this.scheduleReconnect();
    }

    private scheduleReconnect(): void {
        if (this.isStopped) {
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
        if (this.isStopped) {
            return;
        }

        this.closeSocket();

        try {
            const wsUri = new URL(getVaultUrl(this.getSettings()) + "/ws");
            wsUri.protocol = wsUri.protocol === "https:" ? "wss:" : "ws:";

            this.logger.info(`Connecting to WebSocket at ${wsUri.toString()}`);
            this.webSocket = new this.WebSocketImpl(wsUri);
        } catch (error) {
            this.logger.warn(`Cannot initialize WebSocket: ${String(error)}`);
            this.onWebSocketStatusChanged.trigger(false);
            this.scheduleReconnect();

            return;
        }

        const socket = this.webSocket;
        this.resetReceiveDeadline(socket);

        socket.onerror = (): void => {
            this.logger.warn("WebSocket transport error");
            this.reconnect(socket);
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
                this.logger.info("WebSocket connection opened");
                this.onWebSocketStatusChanged.trigger(true);

                if (this.webSocket !== socket) {
                    this.onWebSocketStatusChanged.trigger(false);
                }
            } catch (error) {
                this.logger.warn(
                    `WebSocket handshake failed: ${String(error)}`
                );
                this.reconnect(socket);
            }
        };

        socket.onmessage = (event: { data: unknown }): void => {
            if (this.webSocket !== socket) {
                return;
            }

            try {
                // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
                const message = JSON.parse(
                    String(event.data)
                ) as WebSocketServerMessage;
                this.handleMessage(socket, message);
            } catch (error) {
                this.logger.error(
                    `Error parsing WebSocket message: ${String(error)}`
                );
            }
        };

        socket.onclose = (event: Pick<CloseEvent, "code" | "reason">): void => {
            this.logger.warn(
                `WebSocket closed with code ${event.code} (${event.reason === "" ? "unknown reason" : event.reason})`
            );
            this.reconnect(socket);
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
