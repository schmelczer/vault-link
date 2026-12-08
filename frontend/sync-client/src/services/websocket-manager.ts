import NodeWebSocket from "ws";
import type { Logger } from "../tracing/logger";
import type { SyncSettings } from "../persistence/store";
import type { WebSocketServerMessage } from "./types/WebSocketServerMessage";
import type { WebSocketClientMessage } from "./types/WebSocketClientMessage";
import type { CursorPositionFromClient } from "./types/CursorPositionFromClient";
import type { ClientCursors } from "./types/ClientCursors";
import {
    WEBSOCKET_PING_INTERVAL_MS,
    WEBSOCKET_RECEIVE_TIMEOUT_MS
} from "../consts";
import { EventListeners } from "../utils/data-structures/event-listeners";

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

type ManagedSocket = ClientSocket | NodeWebSocket;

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
    private receiveTimeoutId: ReturnType<typeof setTimeout> | undefined;
    private pingIntervalId: ReturnType<typeof setInterval> | undefined;
    private reconnectTimeoutId: ReturnType<typeof setTimeout> | undefined;
    private webSocket: ManagedSocket | undefined;
    private readonly WebSocketImpl: WebSocketConstructor | typeof NodeWebSocket;

    public constructor(
        private readonly deviceId: string,
        private readonly logger: Logger,
        private readonly getSettings: () => SyncSettings,
        webSocketImplementation?: WebSocketConstructor
    ) {
        this.WebSocketImpl =
            webSocketImplementation ??
            (typeof globalThis.WebSocket !== "undefined"
                ? globalThis.WebSocket
                : NodeWebSocket);
    }

    public get isWebSocketConnected(): boolean {
        return (
            this.webSocket !== undefined &&
            this.webSocket.readyState === this.WebSocketImpl.OPEN
        );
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
        clearTimeout(this.reconnectTimeoutId);
        this.reconnectTimeoutId = undefined;
        this.closeSocket();
    }

    public updateLocalCursors(cursorPositions: CursorPositionFromClient): void {
        if (!this.isWebSocketConnected || !this.webSocket) {
            this.logger.warn(
                "WebSocket is not connected, cannot send cursor positions"
            );
            return;
        }

        try {
            this.send(this.webSocket, {
                type: "cursorPositions",
                ...cursorPositions
            });
            this.logger.debug(
                `Sent cursor positions: ${JSON.stringify(cursorPositions)}`
            );
        } catch (error) {
            this.logger.warn(
                `Failed to send cursor positions: ${String(error)}`
            );
        }
    }

    private send(socket: ManagedSocket, message: WebSocketClientMessage): void {
        socket.send(JSON.stringify(message));
    }

    private resetReceiveDeadline(socket: ManagedSocket): void {
        clearTimeout(this.receiveTimeoutId);
        this.receiveTimeoutId = setTimeout(() => {
            if (this.webSocket === socket && !this.isStopped) {
                this.logger.warn("WebSocket receive deadline expired");
                this.reconnect(socket);
            }
        }, WEBSOCKET_RECEIVE_TIMEOUT_MS);
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Browser timers have no unref method.
        this.receiveTimeoutId.unref?.();
    }

    private startPing(socket: ManagedSocket): void {
        clearInterval(this.pingIntervalId);
        this.pingIntervalId = setInterval(() => {
            if (
                this.webSocket !== socket ||
                this.isStopped ||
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
        }, WEBSOCKET_PING_INTERVAL_MS);
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Browser timers have no unref method.
        this.pingIntervalId.unref?.();
    }

    private closeSocket(): void {
        clearTimeout(this.receiveTimeoutId);
        clearInterval(this.pingIntervalId);
        this.receiveTimeoutId = undefined;
        this.pingIntervalId = undefined;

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

    private reconnect(socket: ManagedSocket): void {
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

        clearTimeout(this.reconnectTimeoutId);
        this.reconnectTimeoutId = setTimeout(() => {
            this.reconnectTimeoutId = undefined;
            this.connect();
        }, this.getSettings().webSocketRetryIntervalMs);
    }

    private connect(): void {
        if (this.isStopped) {
            return;
        }

        this.closeSocket();

        let socket: ManagedSocket;
        try {
            const { remoteUri, vaultName } = this.getSettings();
            const wsUri = new URL(remoteUri);
            wsUri.protocol = wsUri.protocol === "https:" ? "wss:" : "ws:";
            wsUri.pathname = `${wsUri.pathname.replace(/\/$/u, "")}/vaults/${encodeURIComponent(vaultName)}/ws`;
            wsUri.search = "";
            wsUri.hash = "";

            this.logger.info(`Connecting to WebSocket at ${wsUri.toString()}`);
            socket = new this.WebSocketImpl(wsUri);
        } catch (error) {
            this.logger.warn(`Cannot initialize WebSocket: ${String(error)}`);
            this.onWebSocketStatusChanged.trigger(false);
            this.scheduleReconnect();
            return;
        }

        this.webSocket = socket;
        this.resetReceiveDeadline(socket);

        socket.onerror = (): void => {
            this.logger.warn("WebSocket transport error");
            this.reconnect(socket);
        };

        socket.onopen = (): void => {
            if (this.webSocket !== socket || this.isStopped) {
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
            if (this.webSocket !== socket || this.isStopped) {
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
        socket: ManagedSocket,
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
                    `Received cursor positions for ${JSON.stringify(message.clients)}`
                );
                this.onRemoteCursorsUpdateReceived.trigger(message.clients);
                break;
            case "pong":
                this.resetReceiveDeadline(socket);
                break;
        }
    }
}
