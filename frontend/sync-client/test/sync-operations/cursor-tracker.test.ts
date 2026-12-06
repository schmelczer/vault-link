/* eslint-disable @typescript-eslint/no-unsafe-type-assertion */
import assert from "node:assert/strict";
import { it } from "node:test";
import {
    ClientStore,
    createEmptySyncState,
    type RelativePath,
    type VaultUpdateId
} from "../../src/persistence/store";
import type { FileSystemOperations } from "../../src/file-operations/filesystem-operations";
import type { WebSocketManager } from "../../src/services/websocket-manager";
import type { ClientCursors } from "../../src/services/types/ClientCursors";
import { EventListeners } from "../../src/utils/data-structures/event-listeners";
import { hash } from "../../src/utils/hash";
import { CursorTracker } from "../../src/sync-operations/cursor-tracker";

async function createStore(digest: string): Promise<ClientStore> {
    const state = createEmptySyncState("test");
    state.docs.document = {
        path: "note.md",
        basePath: "note.md",
        observedHash: digest,
        baseContent: { version: 1, hash: digest }
    };
    return ClientStore.load(
        {
            load: async () => ({ sync: state }),
            save: async () => undefined
        },
        () => "test"
    );
}

it("stays idle with zero disk reads and zero heartbeats when no cursors or listeners exist", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });
    const content = new TextEncoder().encode("idle");
    const store = await createStore(await hash(content));
    const read = context.mock.fn(async () => ({ content }));
    const sent: unknown[] = [];
    const websocket = {
        isWebSocketConnected: true,
        onWebSocketStatusChanged: new EventListeners<
            (connected: boolean) => unknown
        >(),
        onRemoteCursorsUpdateReceived: new EventListeners<
            (cursors: ClientCursors[]) => Promise<void>
        >(),
        updateLocalCursors: (value: unknown) => sent.push(value)
    } as unknown as WebSocketManager;
    const notifier = new EventListeners<(path: RelativePath) => unknown>();
    const tracker = new CursorTracker(
        store,
        websocket,
        { read } as unknown as FileSystemOperations,
        notifier
    );

    try {
        websocket.onWebSocketStatusChanged.trigger(true);
        await websocket.onRemoteCursorsUpdateReceived.triggerAsync([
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
        await notifier.triggerAsync("note.md");
        context.mock.timers.tick(60_000);
        await Promise.resolve();
        assert.equal(read.mock.callCount(), 0);
        assert.equal(sent.length, 0);
    } finally {
        tracker.reset();
        context.mock.timers.reset();
    }
});

it("keeps the last usable cursor while retaining only the latest future update", async (context) => {
    const content = new TextEncoder().encode("current");
    const contentHash = await hash(content);
    const store = await createStore(contentHash);
    const websocket = {
        isWebSocketConnected: true,
        onWebSocketStatusChanged: new EventListeners(),
        onRemoteCursorsUpdateReceived: new EventListeners<
            (cursors: ClientCursors[]) => Promise<void>
        >(),
        updateLocalCursors: () => undefined
    } as unknown as WebSocketManager;
    const notifier = new EventListeners<(path: RelativePath) => unknown>();
    const tracker = new CursorTracker(
        store,
        websocket,
        { read: async () => ({ content }) } as unknown as FileSystemOperations,
        notifier
    );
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
    for (const remoteVersion of [1, 2, 3]) {
        await websocket.onRemoteCursorsUpdateReceived.triggerAsync([
            cursor(remoteVersion)
        ]);
        assert.equal(received[0]?.documentsWithCursors[0]?.vaultUpdateId, 1);
    }

    assert.ok(store.state.docs.document);
    store.state.docs.document.baseContent = {
        version: 2,
        hash: contentHash
    };
    await notifier.triggerAsync("note.md");
    assert.equal(
        received[0]?.documentsWithCursors[0]?.vaultUpdateId,
        1,
        "superseded future cursors must not reappear"
    );
    store.state.docs.document.baseContent = {
        version: 3,
        hash: contentHash
    };
    await notifier.triggerAsync("note.md");
    assert.equal(received[0].documentsWithCursors[0].vaultUpdateId, 3);
    assert.equal(received[0].documentsWithCursors[0].relativePath, "note.md");
    await websocket.onRemoteCursorsUpdateReceived.triggerAsync([]);
    assert.deepEqual(received, []);
});

it(
    "refreshes unchanged cursors on reconnect and heartbeat, and follows the document through renames",
    { timeout: 5_000 },
    async (context) => {
        context.mock.timers.enable({ apis: ["setInterval"] });
        const content = new TextEncoder().encode("hello");
        let path = "note.md";
        const store = await createStore(await hash(content));
        const sent: {
            documentsWithCursors: {
                relativePath: RelativePath;
                vaultUpdateId: VaultUpdateId | null;
            }[];
        }[] = [];
        let published = Promise.withResolvers<undefined>();
        const websocket = {
            isWebSocketConnected: true,
            onWebSocketStatusChanged: new EventListeners<
                (connected: boolean) => unknown
            >(),
            onRemoteCursorsUpdateReceived: new EventListeners(),
            updateLocalCursors: (value: (typeof sent)[number]) => {
                sent.push(value);
                published.resolve(undefined);
            }
        } as unknown as WebSocketManager;
        const notifier = new EventListeners<(path: RelativePath) => unknown>();
        const read = context.mock.fn(async () => ({ content }));
        const tracker = new CursorTracker(
            store,
            websocket,
            { read } as unknown as FileSystemOperations,
            notifier
        );
        const waitForSend = async (trigger: () => void): Promise<void> => {
            published = Promise.withResolvers<undefined>();
            trigger();
            await published.promise;
        };

        try {
            await tracker.sendLocalCursorsToServer({
                "note.md": [{ start: 1, end: 2 }]
            });
            assert.equal(sent.length, 1);
            await tracker.sendLocalCursorsToServer({
                "note.md": [{ start: 1, end: 2 }]
            });
            assert.equal(sent.length, 1);
            await waitForSend(() => {
                websocket.onWebSocketStatusChanged.trigger(true);
            });
            assert.equal(sent.length, 2);
            await waitForSend(() => {
                context.mock.timers.tick(15_000);
            });
            assert.equal(sent.length, 3);
            path = "renamed.md";
            assert.ok(store.state.docs.document);
            store.state.docs.document.path = path;
            await notifier.triggerAsync(path);
            assert.equal(
                sent.at(-1)?.documentsWithCursors[0]?.relativePath,
                path
            );
            websocket.onWebSocketStatusChanged.trigger(false);
            const count = Number(sent.length);
            const readCount = read.mock.callCount();
            context.mock.timers.tick(30_000);
            await Promise.resolve();
            assert.equal(read.mock.callCount(), readCount);
            assert.equal(sent.length, count);
            await waitForSend(() => {
                websocket.onWebSocketStatusChanged.trigger(true);
            });
            assert.equal(sent.length, count + 1);
        } finally {
            tracker.reset();
            context.mock.timers.reset();
        }
    }
);

for (const interruption of ["disconnect", "reset"] as const) {
    it(`an in-flight cursor read cannot resurrect presence after ${interruption}`, async () => {
        const content = new TextEncoder().encode("current");
        const contentHash = await hash(content);
        const entered = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const store = await createStore(contentHash);
        const websocket = {
            isWebSocketConnected: true,
            onWebSocketStatusChanged: new EventListeners<
                (connected: boolean) => unknown
            >(),
            onRemoteCursorsUpdateReceived: new EventListeners<
                (cursors: ClientCursors[]) => Promise<void>
            >(),
            updateLocalCursors: () => undefined
        } as unknown as WebSocketManager;
        const tracker = new CursorTracker(
            store,
            websocket,
            {
                read: async () => {
                    entered.resolve(undefined);
                    await release.promise;
                    return { content };
                }
            } as unknown as FileSystemOperations,
            new EventListeners<(path: RelativePath) => unknown>()
        );
        let received: ClientCursors[] = [];
        tracker.onRemoteCursorsUpdated.add((cursors) => {
            received = cursors;
        });
        const cursor: ClientCursors = {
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
        };
        const first = websocket.onRemoteCursorsUpdateReceived.triggerAsync([
            cursor
        ]);
        await entered.promise;
        const queued = websocket.onRemoteCursorsUpdateReceived.triggerAsync([
            cursor
        ]);
        if (interruption === "reset") {
            tracker.reset();
        } else {
            websocket.onWebSocketStatusChanged.trigger(false);
        }

        assert.deepEqual(received, []);
        release.resolve(undefined);
        await first;
        await queued;
        assert.deepEqual(
            received,
            [],
            "a retired connection must not restore its cursors"
        );
        tracker.reset();
    });
}

it("a remote cursor becomes outdated if the document advances during its snapshot read", async () => {
    const content = new TextEncoder().encode("old");
    const store = await createStore(await hash(content));
    const entered = Promise.withResolvers<undefined>(),
        release = Promise.withResolvers<undefined>();
    const websocket = {
        isWebSocketConnected: true,
        onWebSocketStatusChanged: new EventListeners<
            (connected: boolean) => unknown
        >(),
        onRemoteCursorsUpdateReceived: new EventListeners<
            (cursors: ClientCursors[]) => Promise<void>
        >(),
        updateLocalCursors: () => undefined
    } as unknown as WebSocketManager;
    const tracker = new CursorTracker(
        store,
        websocket,
        {
            read: async () => {
                entered.resolve(undefined);
                await release.promise;
                return { content };
            }
        } as unknown as FileSystemOperations,
        new EventListeners<(path: RelativePath) => unknown>()
    );
    let outdated: boolean | undefined = undefined;
    tracker.onRemoteCursorsUpdated.add((cursors) => {
        outdated = cursors[0]?.isOutdated;
    });
    const update = websocket.onRemoteCursorsUpdateReceived.triggerAsync([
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
    await entered.promise;
    assert.ok(store.state.docs.document);
    store.state.docs.document.baseContent = {
        version: 2,
        hash: await hash(new TextEncoder().encode("new content"))
    };
    release.resolve(undefined);
    await update;
    assert.equal(outdated, true);
    tracker.reset();
});
