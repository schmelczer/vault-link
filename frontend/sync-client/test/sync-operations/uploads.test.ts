import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    createClientFixture as fixture,
    bytes,
    vaultDoc
} from "../test-helpers";
import type { MetadataPersistenceProvider } from "../../src/persistence/store";
import { hash } from "../../src/utils/content-utils";
import { DocumentSyncStatus } from "../../src/sync-client";
import type { VaultDocument } from "../../src/services/types/VaultDocument";

describe("Publishing local changes", () => {
    it("hashes an upload once during the scan and once to verify the bytes before sending", async (context) => {
        const { client } = await fixture({ "note.md": "sample" });
        context.after(async () => client.destroy());
        const digest = context.mock.method(crypto.subtle, "digest");

        await client.start();

        assert.equal(digest.mock.callCount(), 2);
        assert.equal(
            client.getDocumentSyncingStatus("note.md"),
            DocumentSyncStatus.UP_TO_DATE
        );
    });

    it("uploads routine edits without re-reading unchanged files and uses 304 + atomic PUT", async (context) => {
        const readPaths: string[] = [];
        let notModifiedResponses = 0;

        const f = await fixture(
            { "a.md": "v1", "b.md": "untouched" },
            {
                getDocumentVersionContent: async () =>
                    assert.fail("Uploading an edit must not download its base"),
                getVaultSnapshot: async (ifNoneMatch) => {
                    if (ifNoneMatch !== null) {
                        notModifiedResponses++;
                        return undefined;
                    }

                    return {
                        headEventId: 0,
                        stateTag: "0:empty",
                        documents: []
                    };
                }
            }
        );
        context.after(async () => f.client.destroy());

        await f.client.start();
        assert.equal(f.persistence.snapshot().sync?.headEventId, 2);

        f.disk.boundary = (label): void => {
            if (label.startsWith("read:snapshot:")) {
                readPaths.push(label.slice("read:snapshot:".length));
            }
        };

        await f.disk.userWrite("a.md", bytes("v2"));
        f.client.syncLocallyUpdatedFile({ relativePath: "a.md" });
        await f.client.waitUntilFinished();

        assert.equal(notModifiedResponses >= 1, true);
        assert.equal(readPaths.includes("b.md"), false);

        const saved = f.persistence.snapshot().sync;

        assert.equal(saved?.headEventId, 3);
        assert.equal(saved.docs.a?.baseVersion, 3);
        assert.equal(saved.docs.a.baseContent?.version, 3);
        assert.equal(saved.docs.a.baseContent.hash, await hash(bytes("v2")));
        assert.equal(
            f.client.getDocumentSyncingStatus("a.md"),
            DocumentSyncStatus.UP_TO_DATE
        );
    });

    it("saves only the edited document at scan, upload and acknowledgement", async (context) => {
        const { client, disk, persistence } = await fixture({
            "a.md": "before",
            "b.md": "untouched"
        });
        context.after(async () => client.destroy());
        await client.start();

        const provider: MetadataPersistenceProvider = persistence;
        const save = context.mock.method(provider, "save");
        const edited = bytes("after");
        const digest = await hash(edited);

        await disk.userWrite("a.md", edited);
        client.syncLocallyUpdatedFile({ relativePath: "a.md" });
        await client.waitUntilFinished();

        const commits = save.mock.calls.map(({ arguments: [data, ids] }) => {
            assert.deepEqual(ids, new Set(["a"]));
            assert.equal(data.sync?.docs.a?.observedHash, digest);

            return data.sync;
        });
        const [scan, sending, acknowledged] = commits;

        assert.equal(commits.length, 3);
        assert.equal(scan?.inFlight, undefined);
        assert.equal(sending?.inFlight?.a?.kind, "upload");
        assert.equal(sending.inFlight.a.hash, digest);
        assert.equal(acknowledged?.inFlight, undefined);
        assert.equal(acknowledged?.docs.a?.baseContent?.hash, digest);

        client.requestSync();
        await client.waitUntilFinished();

        assert.equal(save.mock.callCount(), 3);
    });

    it("creates, renames, edits, and deletes files atomically via PUT /documents", async (context) => {
        const f = await fixture({});
        context.after(async () => f.client.destroy());

        await f.client.start();

        await f.disk.userWrite("new.md", bytes("v1"));
        f.client.syncLocallyUpdatedFile({ relativePath: "new.md" });
        await f.client.waitUntilFinished();

        const savedAfterCreate = f.persistence.snapshot().sync;
        const [id] = Object.keys(savedAfterCreate?.remoteDocs ?? {});

        assert.ok(id !== undefined);
        assert.equal(savedAfterCreate?.headEventId, 1);
        assert.equal(savedAfterCreate.docs[id]?.baseVersion, 1);
        assert.equal(savedAfterCreate.docs[id].baseContent?.version, 1);
        assert.equal(savedAfterCreate.remoteDocs[id]?.path, "new.md");

        // Pure local rename -> single rename-only PUT (no content payload).
        await f.disk.userRename("new.md", "moved.md");

        f.client.syncLocallyUpdatedFile({
            oldPath: "new.md",
            relativePath: "moved.md"
        });

        await f.client.waitUntilFinished();

        const savedAfterMove = f.persistence.snapshot().sync;

        assert.equal(savedAfterMove?.headEventId, 2);
        assert.equal(savedAfterMove.remoteDocs[id]?.path, "moved.md");
        assert.equal(savedAfterMove.remoteDocs[id].contentVersion, 1);

        // Local edit -> single PUT advancing contentVersion.
        await f.disk.userWrite("moved.md", bytes("v2"));
        f.client.syncLocallyUpdatedFile({ relativePath: "moved.md" });
        await f.client.waitUntilFinished();

        assert.equal(f.persistence.snapshot().sync?.headEventId, 3);
        assert.equal(
            f.persistence.snapshot().sync?.remoteDocs[id]?.contentVersion,
            3
        );

        // Local delete -> single delete PUT clearing remoteDocs.
        await f.disk.userDelete("moved.md");
        f.client.syncLocallyUpdatedFile({ relativePath: "moved.md" });
        await f.client.waitUntilFinished();

        assert.equal(f.persistence.snapshot().sync?.headEventId, 4);
        assert.equal(f.persistence.snapshot().sync?.remoteDocs[id], undefined);
    });

    it("refreshes a gap after a delete before sending the next write", async (context) => {
        const requests: string[] = [];
        let deleted = false;
        const f = await fixture(
            { "old.md": "old" },
            {
                getVaultSnapshot: async (etag, checkpoint) => {
                    if (!deleted) {
                        return undefined;
                    }

                    assert.equal(etag, null);
                    assert.equal(checkpoint, "3:deleted");
                    requests.push("snapshot");

                    return {
                        headEventId: 3,
                        stateTag: "3:deleted",
                        documents: [vaultDoc("peer", "peer.md", 2, "peer")]
                    };
                },
                getDocumentVersionContent: async () => bytes("peer"),
                putDocument: async (id, request) => {
                    requests.push(request.path ?? "delete");

                    if (request.path === null) {
                        deleted = true;
                        return {
                            type: "Deleted",
                            documentId: id,
                            vaultUpdateId: 3,
                            stateTag: "3:deleted"
                        };
                    }

                    assert.equal(request.baseStateTag, "3:deleted");
                    return {
                        type: "Accepted",
                        document: vaultDoc(id, request.path, 4, "new"),
                        stateTag: "4:new"
                    };
                }
            },
            (state) => {
                state.headEventId = 1;
                state.stateTag = "1:old";
                const { old } = state.docs;
                assert.ok(old?.observedHash !== undefined);

                old.basePath = "old.md";
                old.baseVersion = 1;
                old.baseContent = { version: 1, hash: old.observedHash };
                state.remoteDocs.old = vaultDoc("old", "old.md", 1, "old");
            }
        );
        context.after(async () => f.client.destroy());
        await f.disk.userDelete("old.md");
        await f.disk.userWrite("new.md", bytes("new"));

        await f.client.start();

        assert.deepEqual(requests, ["delete", "snapshot", "new.md"]);
        assert.deepEqual(f.disk.userFiles().get("peer.md"), bytes("peer"));

        const state = f.persistence.snapshot().sync;
        assert.equal(state?.stateTag, "4:new");
        assert.equal(state.pendingStateTag, undefined);
        assert.equal(state.inFlight, undefined);
    });

    it("parks a swap at a path freed by an earlier delete in the same pass", async (context) => {
        const sentPaths: { id: string; path: string | null }[] = [];
        const parking = "a (conflict b).md";
        let eventId = 3;
        const serverDocs = new Map<string, VaultDocument>([
            ["a", vaultDoc("a", "a.md", 1, "alpha")],
            ["b", vaultDoc("b", "b.md", 2, "beta")],
            ["c", vaultDoc("c", parking, 3, "gone")]
        ]);

        const swapped = await fixture(
            { "b.md": "alpha", "a.md": "beta" },
            {
                getVaultSnapshot: async (ifNoneMatch) => {
                    if (ifNoneMatch === `"${eventId}:h"`) {
                        return undefined;
                    }

                    return {
                        headEventId: eventId,
                        stateTag: `${eventId}:h`,
                        documents: [...serverDocs.values()]
                    };
                },
                putDocument: async (id, req) => {
                    sentPaths.push({ id, path: req.path });

                    if (req.path === null) {
                        serverDocs.delete(id);
                        eventId++;

                        return {
                            type: "Deleted",
                            documentId: id,
                            vaultUpdateId: eventId,
                            stateTag: `${eventId}:h`
                        };
                    }

                    // Reject if another document currently holds req.path on the server.
                    for (const [otherId, otherDoc] of serverDocs) {
                        if (otherId !== id && otherDoc.path === req.path) {
                            return { type: "Conflict", headEventId: eventId };
                        }
                    }

                    eventId++;

                    const existing = serverDocs.get(id);
                    const doc: VaultDocument = {
                        ...(existing ?? vaultDoc(id, req.path, eventId, "")),
                        path: req.path,
                        version: eventId
                    };

                    serverDocs.set(id, doc);

                    return {
                        type: "Accepted",
                        document: doc,
                        stateTag: `${eventId}:h`
                    };
                }
            },
            (initial) => {
                initial.headEventId = eventId;
                initial.stateTag = `${eventId}:h`;
                initial.remoteDocs = Object.fromEntries(serverDocs);

                const hashAlpha = initial.docs.b?.observedHash ?? "";
                const hashBeta = initial.docs.a?.observedHash ?? "";

                initial.docs = {
                    a: {
                        path: "b.md",
                        basePath: "a.md",
                        baseVersion: 1,
                        observedHash: hashAlpha,
                        baseContent: { version: 1, hash: hashAlpha }
                    },
                    b: {
                        path: "a.md",
                        basePath: "b.md",
                        baseVersion: 2,
                        observedHash: hashBeta,
                        baseContent: { version: 2, hash: hashBeta }
                    },
                    c: {
                        basePath: parking,
                        baseVersion: 3,
                        baseContent: { version: 3, hash: "gone" }
                    }
                };
            }
        );
        context.after(async () => swapped.client.destroy());

        await swapped.client.start();

        assert.deepEqual(sentPaths, [
            { id: "c", path: null },
            { id: "b", path: parking },
            { id: "a", path: "b.md" },
            { id: "b", path: "a.md" }
        ]);
        assert.equal(serverDocs.has("c"), false);
        assert.equal(serverDocs.get("a")?.path, "b.md");
        assert.equal(serverDocs.get("b")?.path, "a.md");
    });
});
