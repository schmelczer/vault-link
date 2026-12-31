import { parseDeviceId } from "../../src/domain";
import { testId } from "../values";
import { it, type TestContext } from "node:test";
import assert from "node:assert";
import { once } from "node:events";
import { createServer } from "node:net";
import { SyncResetError } from "../../src/errors/errors";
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
    public acknowledge = true;

    public constructor(public url: string | URL) {
        setTimeout(() => {
            if (this.readyState === WebSocket.CONNECTING) {
                this.readyState = WebSocket.OPEN;
                this.onopen?.(new Event("open"));

                if (this.acknowledge) {
                    this.simulateMessage({ type: "pong" });
                }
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
        parseDeviceId("device"),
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

async function startConnected(
    manager: WebSocketManager,
    context: TestContext
): Promise<void> {
    const starting = manager.start();
    context.mock.timers.tick(0);
    await starting;
}

it("preserves the configured URL prefix and encodes the vault", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });

    const connection = mockConnection({
        remoteUri: "https://example.com/sync/",
        vaultName: "team/a ?"
    });

    try {
        await startConnected(connection.manager, context);

        assert.equal(
            String(connection.socket.url),
            "wss://example.com/sync/vaults/team%2Fa%20%3F/ws"
        );
    } finally {
        connection.manager.stop();
    }
});

it(
    "a refused connection rejects all callers waiting for the same handshake",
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
        const manager = new WebSocketManager(
            parseDeviceId("test"),
            logger,
            () => settings
        );
        const statuses: boolean[] = [];
        manager.onWebSocketStatusChanged.add((status) => statuses.push(status));

        const expected = {
            failure: {
                kind: "connectivity",
                action: "checkWebSocket",
                retry: "manual"
            }
        };

        try {
            await Promise.all([
                assert.rejects(manager.start(), expected),
                assert.rejects(manager.start(), expected)
            ]);

            assert.equal(manager.isWebSocketConnected, false);
            assert.deepEqual(statuses, [false]);
        } finally {
            manager.stop();
        }
    }
);

it("retries a constructor failure during reconnection", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    let attempts = 0;

    class FailingSocket extends MockWebSocket {
        public constructor(url: string) {
            if (++attempts === 2) {
                throw new Error("socket allocation failed");
            }

            super(url);
        }
    }

    const connection = mockConnection({}, FailingSocket);
    const { manager } = connection;
    context.after(() => {
        manager.stop();
    });

    await startConnected(manager, context);

    connection.socket.close();
    context.mock.timers.tick(1000);

    assert.equal(manager.isWebSocketConnected, false);

    context.mock.timers.tick(1000);

    assert.equal(attempts, 3);
    assert.equal(manager.isWebSocketConnected, true);
});

it("stopping during the handshake cancels startup and retires the socket", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const connection = mockConnection();
    const { manager } = connection;

    const starting = manager.start();
    manager.stop();
    context.mock.timers.tick(WEBSOCKET_RECEIVE_TIMEOUT_MS);

    await assert.rejects(starting, SyncResetError);
    assert.equal(connection.sockets.length, 1);
    assert.equal(connection.socket.readyState, WebSocket.CLOSED);
});

it("a close before the first reply rejects startup without a reconnect", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const connection = mockConnection();
    const { manager } = connection;

    const starting = manager.start();
    connection.socket.acknowledge = false;
    context.mock.timers.tick(0);
    connection.socket.close(1008, "Rejected");
    context.mock.timers.tick(1000);

    await assert.rejects(starting, /WebSocket closed.*1008.*Rejected/u);
    assert.equal(connection.sockets.length, 1);
    assert.equal(manager.isWebSocketConnected, false);
});

for (const closeBehavior of ["throws", "stays open"]) {
    it(`stop retires a socket even when close ${closeBehavior}`, async (context) => {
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

        await startConnected(manager, context);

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

it("sends handshake and dispatches vault and cursor messages", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });

    const connection = mockConnection({ token: "test-token" });
    const { manager } = connection;
    context.after(() => {
        manager.stop();
    });

    await startConnected(manager, context);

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

it("waits for an accepted handshake before announcing connectivity", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const connection = mockConnection();
    const { manager } = connection;
    const statuses: boolean[] = [];
    manager.onWebSocketStatusChanged.add((connected) => {
        statuses.push(connected);
    });

    context.after(() => {
        manager.stop();
    });

    const starting = manager.start();
    connection.socket.acknowledge = false;
    context.mock.timers.tick(0);
    connection.socket.simulateMessage({ type: "vaultChanged" });

    assert.equal(manager.isWebSocketConnected, false);
    assert.deepEqual(statuses, []);

    connection.socket.simulateMessage({ type: "vaultChanged", headEventId: 0 });
    connection.socket.simulateMessage({ type: "pong" });
    await starting;

    assert.equal(manager.isWebSocketConnected, true);
    assert.deepEqual(statuses, [true]);
});

it("requires a canonical document ID and explicit version or null for each cursor document", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const connection = mockConnection();
    const { manager } = connection;
    context.after(() => {
        manager.stop();
    });

    const document = {
        documentId: testId("note"),
        relativePath: "note.md",
        cursors: [{ start: 0, end: 1 }]
    };

    const send = (selection: object): void => {
        connection.socket.simulateMessage({
            type: "cursorPositions",
            clients: [
                {
                    userName: "writer",
                    deviceId: "phone",
                    documentsWithCursors: [selection]
                }
            ]
        });
    };

    const received: (number | null | undefined)[] = [];

    manager.onRemoteCursorsUpdateReceived.add((clients) => {
        received.push(clients[0]?.documentsWithCursors[0]?.vaultUpdateId);
    });

    const starting = manager.start();
    connection.socket.acknowledge = false;
    context.mock.timers.tick(0);
    send(document);
    send({ ...document, vaultUpdateId: "1" });
    send({ ...document, vaultUpdateId: 1, documentId: "note" });
    send({
        ...document,
        vaultUpdateId: 1,
        documentId: document.documentId.toUpperCase()
    });
    send({ ...document, vaultUpdateId: 1, cursors: [{ start: -1, end: 1 }] });

    assert.equal(manager.isWebSocketConnected, false);
    assert.deepEqual(received, []);

    send({ ...document, vaultUpdateId: null });
    await starting;
    send({ ...document, vaultUpdateId: 1 });
    send(document);

    assert.deepEqual(received, [null, 1]);
});

it("a handshake send failure retires the connection without escaping the open callback", async (context) => {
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
        const starting = manager.start();
        context.mock.timers.tick(0);

        await assert.rejects(starting, /WebSocket handshake failed/u);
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

it("reconnects a connection that stops delivering messages", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });

    const connection = mockConnection();
    const { manager, sockets } = connection;
    const statuses: boolean[] = [];

    manager.onWebSocketStatusChanged.add((status) => statuses.push(status));

    try {
        await startConnected(manager, context);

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

it("does not reconnect while messages keep arriving before the deadline", async (context) => {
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
        await startConnected(manager, context);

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

it("coalesces rapid selections and cancels queued updates on disconnect", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const connection = mockConnection();
    const { manager } = connection;

    await startConnected(manager, context);

    const { socket } = connection;

    const select = (at: number): void => {
        manager.updateLocalCursors({
            documentsWithCursors: [
                {
                    documentId: testId("a"),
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

it("sends periodic ping keepalives independent of cursor updates", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

    const connection = mockConnection();
    const { manager } = connection;

    try {
        await startConnected(manager, context);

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
