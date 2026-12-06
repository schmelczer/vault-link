/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- Test doubles implement only the exercised adapter methods. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CursorTracker } from "../../src/sync-operations/cursor-tracker";
import { EventListeners } from "../../src/utils/data-structures/event-listeners";
import { hash } from "../../src/utils/hash";
import {
    ClientStore,
    createEmptySyncState,
    type RelativePath
} from "../../src/persistence/store";
import type { FileSystemOperations } from "../../src/file-operations/filesystem-operations";
import type { WebSocketManager } from "../../src/services/websocket-manager";
import type { DocumentWithCursors } from "../../src/services/types/DocumentWithCursors";

for (const change of ["version", "identity", "path", "delete"] as const) {
    test(`outgoing cursor is dirty when ${change} changes during its snapshot read`, async (): Promise<void> => {
        const content = new TextEncoder().encode("same bytes");
        const digest = await hash(content);
        const state = createEmptySyncState("test");
        state.docs.a = {
            path: "a.md",
            basePath: "a.md",
            observedHash: digest,
            baseContent: { version: 1, hash: digest }
        };
        const store = await ClientStore.load(
            {
                load: async () => ({ sync: state }),
                save: async () => undefined
            },
            () => "test"
        );
        const sent: { documentsWithCursors: DocumentWithCursors[] }[] = [];
        const websocket = {
            isWebSocketConnected: true,
            onWebSocketStatusChanged: new EventListeners(),
            onRemoteCursorsUpdateReceived: new EventListeners(),
            updateLocalCursors: (data: {
                documentsWithCursors: DocumentWithCursors[];
            }): number => sent.push(data)
        };
        const files = {
            read: async (): Promise<{ content: Uint8Array }> => {
                const current = store.state;
                assert.ok(current.docs.a?.baseContent);
                assert.ok(current.docs.a.path !== undefined);
                if (change === "delete") {
                    delete current.docs.a.path;
                } else if (change === "version") {
                    current.docs.a.baseContent.version = 2;
                } else if (change === "identity") {
                    current.docs.replacement = current.docs.a;
                    Reflect.deleteProperty(current.docs, "a");
                } else {
                    current.docs.a.path = "moved.md";
                }

                return { content };
            }
        };
        const tracker = new CursorTracker(
            store,
            websocket as unknown as WebSocketManager,
            files as unknown as FileSystemOperations,
            new EventListeners<(path: RelativePath) => unknown>()
        );
        await tracker.sendLocalCursorsToServer({
            "a.md": [{ start: 4, end: 4 }]
        });
        assert.equal(sent.length, 1);
        assert.equal(sent[0]?.documentsWithCursors[0]?.vaultUpdateId, null);
        tracker.reset();
    });
}
