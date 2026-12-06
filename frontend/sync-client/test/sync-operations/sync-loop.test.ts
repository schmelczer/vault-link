/* eslint-disable @typescript-eslint/no-unsafe-type-assertion */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fixture, bytes } from "../../../test-support/sync-fixture";
import {
    foldRemoteEventBatch,
    isDocumentUpToDate,
    recoverHistoryState
} from "../../src/sync-operations/sync-loop";
import { createEmptySyncState } from "../../src/persistence/store";
import { hash } from "../../src/utils/hash";

describe("SyncLoop", () => {
    it("resolves inFlight content and manifest receipts via event.requestId during /events-since catchup", () => {
        const state = createEmptySyncState("test");
        state.cursor = 1;
        state.remoteManifest = { fileManifestId: 1, entries: { a: "a.md" } };
        state.docs.a = {
            basePath: "a.md",
            path: "a.md",
            observedHash: "hash-new",
            baseContent: { version: 1, hash: "hash-old" }
        };
        state.inFlight = {
            content: {
                a: {
                    parentVersion: 1,
                    attempts: [{ requestId: "req-content", hash: "hash-new" }]
                }
            },
            manifest: {
                parentManifestId: 1,
                attempts: [{ requestId: "req-manifest" }]
            }
        };

        const folded = foldRemoteEventBatch(
            {
                state,
                remoteManifest: structuredClone(state.remoteManifest),
                heads: {},
                cursor: 1,
                hasRemoteChanges: false,
                hasManifestChanges: false
            },
            {
                headEventId: 3,
                endEventId: 3,
                events: [
                    {
                        type: "content",
                        eventId: 2,
                        requestId: "req-content",
                        document: {
                            documentId: "a",
                            vaultUpdateId: 2,
                            contentSize: 5,
                            updatedDate: "2026-09-19T00:00:00Z",
                            userId: "u",
                            deviceId: "d"
                        }
                    },
                    {
                        type: "fileManifest",
                        eventId: 3,
                        requestId: "req-manifest",
                        fileManifest: {
                            fileManifestId: 3,
                            parentFileManifestId: 1,
                            changes: { a: "moved.md" },
                            directoryChanges: {},
                            userId: "u",
                            deviceId: "d"
                        }
                    }
                ]
            },
            () => false,
            new Set()
        );

        assert.equal(folded.cursor, 3);
        assert.equal(folded.hasRemoteChanges, false);
        assert.equal(folded.state.docs.a?.baseContent?.version, 2);
        assert.equal(folded.state.docs.a.baseContent.hash, "hash-new");
        assert.equal(folded.state.docs.a.basePath, "moved.md");
        assert.equal(folded.state.remoteManifest.fileManifestId, 3);
        assert.equal(folded.state.inFlight?.content?.a, undefined);
        assert.equal(folded.state.inFlight?.manifest, undefined);
    });

    it("skips HTTP polling and full vault scans when WebSocket headEventId is already incorporated", async () => {
        let getEventsCalls = 0;
        let listCalls = 0;
        const f = await fixture(
            { "a.md": "hello" },
            {
                getEvents: async () => {
                    getEventsCalls++;
                    return { headEventId: 0, endEventId: 0, events: [] };
                },
                putFileContent: async () => ({
                    type: "Accepted",
                    documentId: "a",
                    vaultUpdateId: 1,
                    contentSize: 5,
                    updatedDate: "2026-09-19T00:00:00Z",
                    userId: "u",
                    deviceId: "d"
                })
            }
        );

        f.loop.start();
        await f.loop.waitUntilFinished();
        assert.equal(f.store.state.cursor, 1);

        f.disk.boundary = (label): void => {
            if (label.startsWith("read:list:")) {
                listCalls++;
            }
        };

        const eventsBefore = getEventsCalls;
        (
            f.websocket as unknown as { isWebSocketConnected: boolean }
        ).isWebSocketConnected = true;
        await f.websocket.onRemoteVaultUpdateReceived.triggerAsync(1);
        await f.loop.waitUntilFinished();

        assert.equal(getEventsCalls, eventsBefore);
        assert.equal(listCalls, 0);
        await f.loop.stop();
    });

    it("uploads routine edits on the targeted path without walking the vault and advances cursor directly", async () => {
        let listCalls = 0;
        let getEventsCalls = 0;
        let putContentCalls = 0;
        const f = await fixture(
            { "a.md": "v1", "b.md": "untouched" },
            {
                getEvents: async () => {
                    getEventsCalls++;
                    return { headEventId: 0, endEventId: 0, events: [] };
                },
                putFileContent: async (id) => {
                    putContentCalls++;
                    return {
                        type: "Accepted",
                        documentId: id,
                        vaultUpdateId: putContentCalls,
                        contentSize: 2,
                        updatedDate: "2026-09-19T00:00:00Z",
                        userId: "u",
                        deviceId: "d"
                    };
                }
            }
        );

        f.loop.start();
        await f.loop.waitUntilFinished();
        assert.equal(f.store.state.cursor, 2);

        (
            f.websocket as unknown as { isWebSocketConnected: boolean }
        ).isWebSocketConnected = true;
        await f.websocket.onRemoteVaultUpdateReceived.triggerAsync(2);

        const eventsBefore = getEventsCalls;
        f.disk.boundary = (label): void => {
            if (label.startsWith("read:list:")) {
                listCalls++;
            }
        };

        await f.disk.userWrite("a.md", bytes("v2"));
        await f.loop.syncLocallyUpdatedFile({ relativePath: "a.md" });
        await f.loop.waitUntilFinished();

        assert.equal(listCalls, 0);
        assert.equal(getEventsCalls, eventsBefore);
        assert.equal(f.store.state.cursor, 3);
        assert.equal(f.store.state.docs.a?.baseContent?.version, 3);
        assert.equal(
            f.store.state.docs.a.baseContent.hash,
            await hash(bytes("v2"))
        );
        assert.equal(f.loop.isDocumentUpToDate("a.md"), true);
        await f.loop.stop();
    });

    it("recovers cleanly from server backup restore while isolating local unsent edits", () => {
        const state = createEmptySyncState("test");
        state.cursor = 10;
        state.remoteManifest = {
            fileManifestId: 10,
            entries: { clean: "clean.md", edited: "edited.md" }
        };
        state.docs = {
            clean: {
                basePath: "clean.md",
                path: "clean.md",
                observedHash: "h-clean",
                baseContent: { version: 9, hash: "h-clean" }
            },
            edited: {
                basePath: "edited.md",
                path: "edited.md",
                observedHash: "h-dirty",
                baseContent: { version: 9, hash: "h-old" }
            }
        };

        const recovered = recoverHistoryState(
            state,
            {
                clean: { type: "present", hash: "h-clean" },
                edited: { type: "present", hash: "h-dirty" }
            },
            () => "fresh-id"
        );

        assert.equal(recovered.cursor, undefined);
        assert.equal(recovered.docs.clean?.recoveryHash, "h-clean");
        assert.equal(recovered.docs.edited, undefined);
        assert.equal(recovered.docs["fresh-id"]?.path, "edited.md");
        assert.equal(recovered.docs["fresh-id"].recoveryHash, undefined);
    });

    it("reports isDocumentUpToDate false while inFlight receipts exist", () => {
        const state = createEmptySyncState("test");
        state.cursor = 2;
        state.remoteManifest = { fileManifestId: 2, entries: { a: "a.md" } };
        state.docs.a = {
            basePath: "a.md",
            path: "a.md",
            observedHash: "h1",
            baseContent: { version: 2, hash: "h1" }
        };
        const ctx = {
            hasScanned: true,
            dirtyPaths: new Set<string>(),
            ignoredFiles: new Set<string>(),
            isIgnored: (): boolean => false
        };
        assert.equal(isDocumentUpToDate(state, "a.md", ctx), true);

        state.inFlight = {
            manifest: { parentManifestId: 2, attempts: [{ requestId: "r1" }] }
        };
        assert.equal(isDocumentUpToDate(state, "a.md", ctx), false);
    });
});
