import { it } from "node:test";
import assert from "node:assert";
import { once } from "node:events";
import { createServer } from "node:net";
import { WebSocketManager } from "../../src/services/websocket-manager";
import {
    WEBSOCKET_PING_INTERVAL_MS,
    WEBSOCKET_RECEIVE_TIMEOUT_MS
} from "../../src/consts";
import { Logger, LogLevel } from "../../src/tracing/logger";
import {
    DEFAULT_SETTINGS,
    type SyncSettings
} from "../../src/persistence/settings";

class MockWebSocket {
    public static OPEN = 1;
    public readyState: WebSocket["readyState"] = WebSocket.CONNECTING;
    public onopen: ((event: Event) => void) | null = null;
    public onclose: ((event: CloseEvent) => void) | null = null;
    public onmessage: ((event: MessageEvent<string>) => void) | null = null;
    public onerror: ((event: Event) => void) | null = null;

    public sentMessages: string[] = [];

    public constructor(public url: string | URL) {
        setTimeout(() => {
            if (this.readyState === WebSocket.CONNECTING) {
                this.readyState = WebSocket.OPEN;
                this.onopen?.(new Event("open"));
            }
        }, 0);
    }

    public send(data: string): void {
        if (this.readyState !== WebSocket.OPEN) {
            throw new Error("WebSocket is not open");
        }

        this.sentMessages.push(data);
    }

    public close(code?: number, reason?: string): void {
        this.readyState = WebSocket.CLOSED;
        this.onclose?.(
            new CloseEvent("close", {
                code: code ?? 1000,
                reason: reason ?? ""
            })
        );
    }

    public simulateMessage(data: unknown): void {
        this.onmessage?.(
            new MessageEvent("message", { data: JSON.stringify(data) })
        );
    }
}

function mockConnection(
    settings: Partial<SyncSettings> = {},
    Socket = MockWebSocket
): {
    manager: WebSocketManager;
    logger: Logger;
    sockets: MockWebSocket[];
    readonly socket: MockWebSocket;
} {
    const sockets: MockWebSocket[] = [];

    class CapturedSocket extends Socket {
        public constructor(url: string | URL) {
            super(url);
            sockets.push(this);
        }
    }

    const logger = new Logger();
    const resolved: SyncSettings = {
        ...DEFAULT_SETTINGS,
        remoteUri: "http://test",
        webSocketRetryIntervalMs: 1000,
        ...settings
    };

    const manager = new WebSocketManager(
        "device",
        logger,
        () => resolved,
        CapturedSocket
    );

    return {
        manager,
        logger,
        sockets,

        get socket(): MockWebSocket {
            const socket = sockets.at(-1);
            assert.ok(socket);

            return socket;
        }
    };
}

it("preserves the configured URL prefix and encodes the vault", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });

    const connection = mockConnection({
        remoteUri: "https://example.com/sync/",
        vaultName: "team/a ?"
    });
    connection.manager.start();

    try {
        assert.equal(
            String(connection.socket.url),
            "wss://example.com/sync/vaults/team%2Fa%20%3F/ws"
        );
    } finally {
        connection.manager.stop();
    }
});

it(
    "refused WebSocket connections and replacing a connecting socket do not emit unhandled errors",
    { timeout: 5_000 },
    async () => {
        const server = createServer();

        server.listen(0, "127.0.0.1");
        await once(server, "listening");

        const address = server.address();
        assert(address !== null && typeof address !== "string");

        await server[Symbol.asyncDispose]();

        const logger = new Logger();
        const settings: SyncSettings = {
            ...DEFAULT_SETTINGS,
            remoteUri: `http://127.0.0.1:${address.port}`,
            webSocketRetryIntervalMs: 10
        };
        const manager = new WebSocketManager("test", logger, () => settings);
        let closes = 0;
        const disconnected = Promise.withResolvers<undefined>();

        manager.onWebSocketStatusChanged.add((connected) => {
            if (!connected && ++closes >= 2) {
                disconnected.resolve(undefined);
            }
        });

        try {
            manager.start();
            manager.start();

            await disconnected.promise;
            assert.equal(manager.isWebSocketConnected, false);
        } finally {
            manager.stop();
        }
    }
);

for (const failedAttempt of [1, 2]) {
    it(`recovers from a WebSocket constructor failure on attempt ${failedAttempt}`, (context) => {
        context.mock.timers.enable({ apis: ["setTimeout"] });

        let attempts = 0;

        class FailingSocket extends MockWebSocket {
            public constructor(url: string) {
                if (++attempts === failedAttempt) {
                    throw new Error("socket allocation failed");
                }

                super(url);
            }
        }

        const connection = mockConnection({}, FailingSocket);
        const { manager } = connection;

        try {
            assert.doesNotThrow(() => {
                manager.start();
            });

            context.mock.timers.tick(0);

            if (failedAttempt === 2) {
                connection.socket.close();
            }

            assert.doesNotThrow(() => {
                context.mock.timers.tick(1000);
            });

            context.mock.timers.tick(1000);

            assert.equal(attempts, failedAttempt + 1);
            assert.equal(manager.isWebSocketConnected, true);
        } finally {
            manager.stop();
        }
    });
}

for (const closeBehavior of ["throws", "stays open"]) {
    it(`stop retires a socket even when close ${closeBehavior}`, (context) => {
        context.mock.timers.enable({ apis: ["setTimeout"] });

        class BrokenCloseSocket extends MockWebSocket {
            public override close(): void {
                if (closeBehavior === "throws") {
                    throw new Error("close failed");
                }
            }
        }

        const connection = mockConnection({}, BrokenCloseSocket);
        const { manager } = connection;
        let connected = false,
            delivered = 0;

        manager.onWebSocketStatusChanged.add((status) => {
            connected = status;
        });

        manager.onRemoteVaultUpdateReceived.add(() => {
            delivered++;
        });

        manager.start();
        context.mock.timers.tick(0);

        const { socket } = connection;
        const delayedMessage = socket.onmessage;
        manager.stop();

        assert.equal(manager.isWebSocketConnected, false);
        assert.equal(connected, false);

        socket.simulateMessage({
            type: "vaultChanged",
            headEventId: 1
        });

        delayedMessage?.(
            new MessageEvent("message", {
                data: JSON.stringify({
                    type: "vaultChanged",
                    headEventId: 2
                })
            })
        );

        assert.equal(delivered, 0);
    });
}

it("sends handshake and dispatches vault and cursor messages", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });

    const connection = mockConnection({ token: "test-token" });
    const { manager } = connection;
    context.after(() => {
        manager.stop();
    });

    manager.start();
    context.mock.timers.tick(0);

    const { socket } = connection;

    assert.deepEqual(JSON.parse(socket.sentMessages[0] ?? ""), {
        type: "handshake",
        token: "test-token",
        deviceId: "device"
    });

    const heads: number[] = [];
    let receivedCursors = false;

    manager.onRemoteVaultUpdateReceived.add((head) => {
        heads.push(head);
    });

    manager.onRemoteCursorsUpdateReceived.add(() => {
        receivedCursors = true;
    });

    socket.simulateMessage({ type: "vaultChanged", headEventId: 1 });
    socket.simulateMessage({ type: "cursorPositions", clients: [] });

    assert.deepEqual(heads, [1]);
    assert.equal(receivedCursors, true);

    manager.stop();

    assert.equal(manager.isWebSocketConnected, false);
    assert.equal(socket.onmessage, null);
});

it("a handshake send failure retires the connection without escaping the open callback", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });

    class BrokenSendSocket extends MockWebSocket {
        public override send(): void {
            throw new Error("transport closed during open");
        }
    }

    const { manager, logger } = mockConnection({}, BrokenSendSocket);
    const statuses: boolean[] = [];
    manager.onWebSocketStatusChanged.add((status) => statuses.push(status));

    try {
        manager.start();

        assert.doesNotThrow(() => {
            context.mock.timers.tick(0);
        });
        assert.equal(manager.isWebSocketConnected, false);
        assert.equal(statuses.at(-1), false);
        assert(
            logger
                .getMessages(LogLevel.WARNING)
                .some((line) =>
                    line.message.includes("WebSocket handshake failed")
                )
        );
        assert(
            !statuses.includes(true),
            "a failed handshake must never announce a connection"
        );
    } finally {
        manager.stop();
    }
});

it("reconnects a connection that stops delivering messages", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });

    const connection = mockConnection();
    const { manager, sockets } = connection;
    const statuses: boolean[] = [];

    manager.onWebSocketStatusChanged.add((status) => statuses.push(status));

    try {
        manager.start();
        context.mock.timers.tick(0);

        assert.equal(manager.isWebSocketConnected, true);
        assert.equal(sockets.length, 1);

        const silentSocket = connection.socket;
        context.mock.timers.tick(WEBSOCKET_RECEIVE_TIMEOUT_MS);

        assert.equal(manager.isWebSocketConnected, false);
        assert.equal(statuses.at(-1), false);
        assert.equal(silentSocket.onmessage, null);

        context.mock.timers.tick(1000);
        context.mock.timers.tick(0);

        assert.equal(sockets.length, 2);

        silentSocket.close();
        assert.equal(manager.isWebSocketConnected, true);
    } finally {
        manager.stop();
    }
});

it("does not reconnect while messages keep arriving before the deadline", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });

    const connection = mockConnection();
    const { manager, sockets } = connection;
    let disconnected = 0;

    manager.onWebSocketStatusChanged.add((status) => {
        if (!status) {
            disconnected++;
        }
    });

    try {
        manager.start();
        context.mock.timers.tick(0);

        const { socket } = connection;
        assert.equal(sockets.length, 1);

        context.mock.timers.tick(10_000);
        socket.simulateMessage({ type: "vaultChanged", headEventId: 1 });
        context.mock.timers.tick(10_000);
        socket.simulateMessage({ type: "pong" });
        context.mock.timers.tick(WEBSOCKET_RECEIVE_TIMEOUT_MS - 20_000);

        assert.equal(manager.isWebSocketConnected, true);
        assert.equal(disconnected, 0);
        assert.equal(sockets.length, 1);
    } finally {
        manager.stop();
    }
});

it("coalesces rapid selections and cancels queued updates on disconnect", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const connection = mockConnection();
    const { manager } = connection;
    manager.start();
    context.mock.timers.tick(0);
    const { socket } = connection;

    const select = (at: number): void => {
        manager.updateLocalCursors({
            documentsWithCursors: [
                {
                    documentId: "a",
                    relativePath: "a.md",
                    vaultUpdateId: 1,
                    cursors: [{ start: at, end: at }]
                }
            ]
        });
    };

    for (let i = 0; i < 90; ++i) {
        select(i);
    }

    assert.equal(socket.sentMessages.length, 2);

    context.mock.timers.tick(40);

    assert.equal(socket.sentMessages.length, 3);
    assert.match(socket.sentMessages[2] ?? "", /"start":89/u);

    select(90);
    manager.stop();
    context.mock.timers.tick(40);

    assert.equal(socket.sentMessages.length, 3);
});

it("sends periodic ping keepalives independent of cursor updates", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

    const connection = mockConnection();
    const { manager } = connection;

    try {
        manager.start();
        context.mock.timers.tick(0);

        const { socket } = connection;
        assert.equal(socket.sentMessages.length, 1);

        context.mock.timers.tick(WEBSOCKET_PING_INTERVAL_MS);

        assert.equal(socket.sentMessages.length, 2);
        assert.deepEqual(JSON.parse(socket.sentMessages[1] ?? ""), {
            type: "ping"
        });
    } finally {
        manager.stop();
    }
});
