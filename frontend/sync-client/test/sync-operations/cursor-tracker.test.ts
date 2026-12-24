import assert from "node:assert/strict";
import { it } from "node:test";
import { SyncJournal } from "../../src/persistence/journal";
import { ClientStore } from "../../src/persistence/store";
import { createEmptySyncState } from "../../src/persistence/state";
import { getVaultKey } from "../../src/persistence/settings";
import type { ClientCursors } from "../../src/services/types/ClientCursors";
import type { CursorPositionFromClient } from "../../src/services/types/CursorPositionFromClient";
import { EventListeners } from "../../src/utils/data-structures/event-listeners";
import { CursorTracker } from "../../src/sync-operations/cursor-tracker";

type CursorTransport = ConstructorParameters<typeof CursorTracker>[1];

async function createStore(digest = "hash-v1"): Promise<ClientStore> {
    const state = createEmptySyncState(getVaultKey(undefined));

    state.docs.document = {
        path: "note.md",
        basePath: "note.md",
        observedHash: digest,
        baseContent: { version: 1, hash: digest }
    };

    return ClientStore.load({
        load: async () => ({ sync: state }),
        save: async () => undefined
    });
}

it("stays idle with zero heartbeats when no cursors or listeners exist", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });

    const store = await createStore();
    const sent: unknown[] = [];
    const websocket: CursorTransport = {
        isWebSocketConnected: true,
        onWebSocketStatusChanged: new EventListeners(),
        onRemoteCursorsUpdateReceived: new EventListeners(),
        updateLocalCursors: (value: unknown) => {
            sent.push(value);
        }
    };
    const tracker = new CursorTracker(store, websocket);

    try {
        websocket.onWebSocketStatusChanged.trigger(true);
        websocket.onRemoteCursorsUpdateReceived.trigger([
            {
                userName: "Other",
                deviceId: "device",
                documentsWithCursors: [
                    {
                        documentId: "document",
                        relativePath: "note.md",
                        vaultUpdateId: 1,
                        cursors: [{ start: 0, end: 1 }]
                    }
                ]
            }
        ]);

        tracker.refresh();
        context.mock.timers.tick(60_000);

        assert.equal(sent.length, 0);
    } finally {
        tracker.reset();
        context.mock.timers.reset();
    }
});

it("hides cursors ahead of local version until sync catches up and refreshes", async (context) => {
    const store = await createStore("hash-v1");

    const websocket: CursorTransport = {
        isWebSocketConnected: true,
        onWebSocketStatusChanged: new EventListeners(),
        onRemoteCursorsUpdateReceived: new EventListeners(),
        updateLocalCursors: () => undefined
    };
    const tracker = new CursorTracker(store, websocket);
    context.after(() => {
        tracker.reset();
    });

    let received: ClientCursors[] = [];

    tracker.onRemoteCursorsUpdated.add((cursors) => {
        received = cursors;
    });

    const cursor = (version: number): ClientCursors => ({
        userName: "Other",
        deviceId: "device",
        documentsWithCursors: [
            {
                documentId: "document",
                relativePath: "old-name.md",
                vaultUpdateId: version,
                cursors: [{ start: version, end: version }]
            }
        ]
    });

    websocket.onRemoteCursorsUpdateReceived.trigger([cursor(1)]);
    assert.equal(received[0]?.documentsWithCursors[0]?.vaultUpdateId, 1);

    websocket.onRemoteCursorsUpdateReceived.trigger([cursor(3)]);

    assert.equal(received.length, 0);

    assert.ok(store.state.docs.document);

    const journal = new SyncJournal(store);
    journal.setDoc("document", {
        ...store.state.docs.document,
        baseContent: { version: 3, hash: "hash-v1" }
    });
    await journal.commit();

    tracker.refresh();

    assert.equal(received[0].documentsWithCursors[0].vaultUpdateId, 3);
    assert.equal(received[0].documentsWithCursors[0].relativePath, "note.md");

    websocket.onRemoteCursorsUpdateReceived.trigger([]);
    assert.deepEqual(received, []);
});

it("refreshes unchanged cursors on reconnect and heartbeat, and marks dirty edits", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });

    const store = await createStore("hash-v1");
    let dirty = false;
    const sent: CursorPositionFromClient[] = [];

    let connected = false;
    const websocket: CursorTransport = {
        get isWebSocketConnected(): boolean {
            return connected;
        },

        onWebSocketStatusChanged: new EventListeners(),
        onRemoteCursorsUpdateReceived: new EventListeners(),
        updateLocalCursors: (value) => {
            sent.push(value);
        }
    };

    const tracker = new CursorTracker(store, websocket, () => dirty);

    try {
        const selection = { start: 2, end: 1 };

        tracker.sendLocalCursorsToServer({ "note.md": [selection] });
        selection.start = 9;

        assert.equal(sent.at(0), undefined);

        connected = true;
        websocket.onWebSocketStatusChanged.trigger(true);

        const first = sent[0]?.documentsWithCursors[0];
        assert.equal(sent.length, 1);
        assert.equal(first?.vaultUpdateId, 1);
        assert.deepEqual(first.cursors, [{ start: 1, end: 2 }]);

        // Unchanged cursor does not re-send.
        tracker.sendLocalCursorsToServer({
            "note.md": [{ start: 1, end: 2 }]
        });

        assert.equal(sent.length, 1);

        // Unrelated file notifications must not force duplicate cursor messages.
        for (let i = 0; i < 100; i++) {
            tracker.refresh();
        }

        assert.equal(sent.length, 1);

        // Dirty local edits publish null version.
        dirty = true;
        tracker.refresh();

        assert.equal(sent.at(-1)?.documentsWithCursors[0]?.vaultUpdateId, null);

        dirty = false;

        // Reconnect and heartbeat re-publish active cursors.
        const beforeReconnect = sent.length;
        websocket.onWebSocketStatusChanged.trigger(true);

        assert.equal(sent.length, beforeReconnect + 1);
        assert.equal(sent.at(-1)?.documentsWithCursors[0]?.vaultUpdateId, 1);

        context.mock.timers.tick(15_000);
        assert.equal(sent.length, beforeReconnect + 2);

        // Stops heartbeats while disconnected and resumes on reconnect.
        websocket.onWebSocketStatusChanged.trigger(false);

        const count = sent.length;
        context.mock.timers.tick(30_000);

        assert.equal(sent.length, count);

        websocket.onWebSocketStatusChanged.trigger(true);
        assert.equal(sent.length, count + 1);
    } finally {
        tracker.reset();
        context.mock.timers.reset();
    }
});

it("marks remote cursors outdated when the local document diverges or advances", async (context) => {
    const store = await createStore("hash-v1");
    let dirty = false;
    const websocket: CursorTransport = {
        isWebSocketConnected: true,
        onWebSocketStatusChanged: new EventListeners(),
        onRemoteCursorsUpdateReceived: new EventListeners(),
        updateLocalCursors: () => undefined
    };
    const tracker = new CursorTracker(store, websocket, () => dirty);
    context.after(() => {
        tracker.reset();
    });

    let outdated: boolean | undefined = undefined;

    tracker.onRemoteCursorsUpdated.add((cursors) => {
        outdated = cursors[0]?.isOutdated;
    });

    websocket.onRemoteCursorsUpdateReceived.trigger([
        {
            userName: "Other",
            deviceId: "device",
            documentsWithCursors: [
                {
                    documentId: "document",
                    relativePath: "note.md",
                    vaultUpdateId: 1,
                    cursors: [{ start: 0, end: 1 }]
                }
            ]
        }
    ]);

    assert.equal(outdated, false);

    dirty = true;
    tracker.refresh();

    assert.equal(outdated, true);

    dirty = false;
    assert.ok(store.state.docs.document);

    const journal = new SyncJournal(store);
    journal.setDoc("document", {
        ...store.state.docs.document,
        path: "note.md",
        baseContent: { version: 2, hash: "hash-v2" },
        observedHash: "hash-v2"
    });
    await journal.commit();

    tracker.refresh();

    assert.equal(outdated, true);
});

it("clearing a restored history keeps the local heartbeat on a live socket", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });
    const send = context.mock.fn();
    const tracker = new CursorTracker(await createStore(), {
        isWebSocketConnected: true,
        onWebSocketStatusChanged: new EventListeners(),
        onRemoteCursorsUpdateReceived: new EventListeners(),
        updateLocalCursors: send
    });
    context.after(() => {
        tracker.reset();
    });
    tracker.sendLocalCursorsToServer({ "note.md": [{ start: 0, end: 0 }] });

    tracker.resetHistory();
    tracker.refresh();
    const before = send.mock.callCount();
    context.mock.timers.tick(15_000);

    assert.equal(send.mock.callCount(), before + 1);
});
