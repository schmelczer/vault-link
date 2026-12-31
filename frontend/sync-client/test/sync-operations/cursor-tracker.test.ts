import { parseRelativePath, parseVaultUpdateId } from "../../src/domain";
import { testId, testHash } from "../values";
import assert from "node:assert/strict";
import { it } from "node:test";
import { SyncJournal } from "../../src/persistence/journal";
import { ClientStore } from "../../src/persistence/store";
import { createEmptySyncState } from "../../src/persistence/state";
import { getVaultKey } from "../../src/persistence/settings";
import type { ClientCursors } from "../../src/services/types/ClientCursors";
import type { CursorPositionFromClient } from "../../src/services/types/CursorPositionFromClient";
import { WebSocketManager } from "../../src/services/websocket-manager";
import { EventListeners } from "../../src/utils/data-structures/event-listeners";
import {
    CursorTracker,
    type RemoteClientCursors
} from "../../src/sync-operations/cursor-tracker";
import { createClientFixture } from "../test-helpers";

type CursorTransport = ConstructorParameters<typeof CursorTracker>[1];

async function createStore(digest = "hash-v1"): Promise<ClientStore> {
    const state = createEmptySyncState(getVaultKey(undefined));

    state.docs[testId("document")] = {
        path: parseRelativePath("note.md"),
        basePath: parseRelativePath("note.md"),
        observedHash: testHash(digest),
        baseContent: { version: parseVaultUpdateId(1), hash: testHash(digest) }
    };

    return ClientStore.load({
        load: async () => ({ sync: state }),
        save: async () => undefined
    });
}

it("keeps selections within the server limits on send and reconnect", async (context) => {
    const store = await createStore();
    const sent: CursorPositionFromClient[] = [];
    const websocket: CursorTransport = {
        isWebSocketConnected: true,
        onWebSocketStatusChanged: new EventListeners(),
        onRemoteCursorsUpdateReceived: new EventListeners(),
        updateLocalCursors: (value) => {
            sent.push(value);
        }
    };
    const tracker = new CursorTracker(store, websocket);
    context.after(() => {
        tracker.reset();
    });

    tracker.sendLocalCursorsToServer({
        "note.md": [
            { start: -1, end: 0 },
            { start: 1, end: NaN },
            ...Array.from({ length: 1025 }, (_, i) => ({ start: i, end: i }))
        ]
    });
    websocket.onWebSocketStatusChanged.trigger(false);
    websocket.onWebSocketStatusChanged.trigger(true);

    assert.equal(sent.length, 2);
    for (const update of sent) {
        const spans = update.documentsWithCursors[0]?.cursors;
        assert.equal(spans?.length, 1024);
        assert.deepEqual(spans[0], { start: 0, end: 0 });
    }
});

it("withdraws ignored selections and resumes with the latest selection when eligible", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });
    const { client } = await createClientFixture({ "private/note.md": "text" });
    context.after(async () => client.destroy());
    const sent = context.mock.method(
        WebSocketManager.prototype,
        "updateLocalCursors"
    );
    const latest = (): ClientCursors["documentsWithCursors"] | undefined =>
        sent.mock.calls.at(-1)?.arguments[0].documentsWithCursors;
    const path = "private/note.md";

    await client.start();
    client.updateLocalCursors({ [path]: [{ start: 1, end: 1 }] });

    assert.equal(latest()?.[0]?.relativePath, path);

    await client.setSettings({ ignorePatterns: ["private/**"] });

    assert.deepEqual(latest(), []);
    const count = sent.mock.callCount();

    client.updateLocalCursors({ [path]: [{ start: 2, end: 3 }] });
    context.mock.timers.tick(15_000);

    assert.equal(sent.mock.callCount(), count);

    await client.setSettings({ ignorePatterns: [] });

    assert.deepEqual(latest()?.[0]?.cursors, [{ start: 2, end: 3 }]);
});

it("filters excluded documents before checking remote cursor versions", async (context) => {
    const { client, emitServerMessage } = await createClientFixture({
        "visible.md": { id: "visible", text: "text" },
        "private/note.md": { id: "hidden", text: "text" }
    });
    context.after(async () => client.destroy());
    await client.setSettings({ ignorePatterns: ["private/**"] });
    await client.start();

    let visible: RemoteClientCursors[] = [];
    client.onRemoteCursorsUpdated.add((clients) => {
        visible = clients;
    });

    const selection = {
        documentId: testId("visible"),
        relativePath: "visible.md",
        vaultUpdateId: 1,
        cursors: [{ start: 1, end: 1 }]
    };
    const hidden = {
        ...selection,
        documentId: testId("hidden"),
        relativePath: "old-name.md",
        vaultUpdateId: 100
    };
    const draft = {
        ...selection,
        documentId: testId("unknown"),
        relativePath: "private/draft.md",
        vaultUpdateId: null
    };

    emitServerMessage({
        type: "cursorPositions",
        clients: [
            {
                userName: "Other",
                deviceId: "one",
                documentsWithCursors: [hidden, draft, selection]
            },
            {
                userName: "Other",
                deviceId: "two",
                documentsWithCursors: [draft]
            }
        ]
    });

    assert.equal(visible.length, 1);
    assert.deepEqual(visible[0], {
        userName: "Other",
        deviceId: "one",
        documentsWithCursors: [{ ...selection, isOutdated: false }]
    });

    await client.setSettings({ maxFileSizeMB: 0 });

    assert.deepEqual(visible, []);
});

it("shows fresh and stale selections independently and skips future and unknown documents", async (context) => {
    const { client, emitServerMessage } = await createClientFixture({
        "first.md": { id: "first", text: "first" },
        "second.md": { id: "second", text: "second" },
        "third.md": { id: "third", text: "third" }
    });
    context.after(async () => client.destroy());
    await client.start();

    let visible: RemoteClientCursors[] = [];
    client.onRemoteCursorsUpdated.add((clients) => {
        visible = clients;
    });

    const first = {
        documentId: testId("first"),
        relativePath: "first.md",
        vaultUpdateId: 1,
        cursors: [{ start: 1, end: 1 }]
    };
    const second = {
        ...first,
        documentId: testId("second"),
        relativePath: "second.md",
        vaultUpdateId: null
    };

    emitServerMessage({
        type: "cursorPositions",
        clients: [
            {
                userName: "Other",
                deviceId: "one",
                documentsWithCursors: [
                    {
                        ...first,
                        documentId: testId("third"),
                        relativePath: "third.md",
                        vaultUpdateId: 999
                    },
                    {
                        ...first,
                        documentId: testId("unknown"),
                        vaultUpdateId: null
                    },
                    second,
                    first
                ]
            }
        ]
    });

    assert.deepEqual(visible[0]?.documentsWithCursors, [
        { ...second, isOutdated: true },
        { ...first, isOutdated: false }
    ]);
});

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
                        documentId: testId("document"),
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

    let received: RemoteClientCursors[] = [];

    tracker.onRemoteCursorsUpdated.add((cursors) => {
        received = cursors;
    });

    const cursor = (version: number): ClientCursors => ({
        userName: "Other",
        deviceId: "device",
        documentsWithCursors: [
            {
                documentId: testId("document"),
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

    assert.ok(store.state.docs[testId("document")]);

    const journal = new SyncJournal(store);
    journal.setDoc(testId("document"), {
        ...store.state.docs[testId("document")],
        baseContent: {
            version: parseVaultUpdateId(3),
            hash: testHash("hash-v1")
        }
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
    tracker.setHeartbeatInterval(15_000);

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
        outdated = cursors[0]?.documentsWithCursors[0]?.isOutdated;
    });

    websocket.onRemoteCursorsUpdateReceived.trigger([
        {
            userName: "Other",
            deviceId: "device",
            documentsWithCursors: [
                {
                    documentId: testId("document"),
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
    assert.ok(store.state.docs[testId("document")]);

    const journal = new SyncJournal(store);
    journal.setDoc(testId("document"), {
        ...store.state.docs[testId("document")],
        path: parseRelativePath("note.md"),
        baseContent: {
            version: parseVaultUpdateId(2),
            hash: testHash("hash-v2")
        },
        observedHash: testHash("hash-v2")
    });
    await journal.commit();

    tracker.refresh();

    assert.equal(outdated, true);
});

it("refreshes active selections at the advertised server interval", async (context) => {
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
    tracker.setHeartbeatInterval(500);
    context.mock.timers.tick(1500);

    assert.equal(send.mock.callCount(), 4);

    tracker.setHeartbeatInterval(15_000);
    context.mock.timers.tick(1500);

    assert.equal(send.mock.callCount(), 4);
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
    tracker.setHeartbeatInterval(15_000);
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
