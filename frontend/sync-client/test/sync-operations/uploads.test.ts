import {parseStateTag, parseVaultUpdateId, parseRelativePath, documentKeys} from "../../src/domain";
import {testId, testHash} from "../values";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    createClientFixture as fixture,
    bytes,
    setSyncBase,
    vaultDoc
} from "../test-helpers";
import type { MetadataPersistenceProvider } from "../../src/persistence/store";
import { hash } from "../../src/utils/content-utils";
import { DocumentSyncStatus } from "../../src/sync-client";
import { SyncType } from "../../src/tracing/sync-history";
import { SyncError } from "../../src/errors/errors";

describe("Publishing local changes", () => {
    it("continues independent uploads after a 413 and retries a corrected file", async (context) => {
        const uploads: string[] = [];
        let reject = true;
        const { client, disk, persistence } = await fixture(
            {
                "a.bin": { id: "large", text: "too large" },
                "b.md": { id: "small", text: "hello" }
            },
            {
                observePut: (id) => {
                    uploads.push(id);
                    if (reject && id === testId("large")) {
                        throw new SyncError("HTTP 413", {
                            kind: "storage",
                            action: "reduceFileSize",
                            retry: "nextSync",
                            status: 413,
                            path: "a.bin"
                        });
                    }
                }
            }
        );
        context.after(async () => client.destroy());

        await assert.rejects(client.start(), SyncError);

        assert.deepEqual(client.lastFailure, {
            kind: "storage",
            action: "reduceFileSize",
            retry: "nextSync",
            status: 413,
            path: "a.bin"
        });

        const skipped = client.history.entries.find(
            (entry) => entry.details.type === SyncType.SKIPPED
        );

        assert.ok(skipped && "error" in skipped);
        assert.deepEqual(skipped.error, client.lastFailure);
        assert.deepEqual(uploads, ["large", "small"].map(testId));
        assert.equal(persistence.snapshot().sync?.remoteDocs[testId("small")]?.version, 1);
        assert.equal(persistence.snapshot().sync?.inFlight, undefined);

        reject = false;
        await disk.userWrite("a.bin", bytes("ok"));
        client.syncLocallyUpdatedFiles(["a.bin"]);
        await client.waitUntilFinished();

        assert.deepEqual(uploads, ["large", "small", "large"].map(testId));
        assert.equal(persistence.snapshot().sync?.remoteDocs[testId("large")]?.version, 2);
    });

    it("keeps the document ID when a tracked file moves out of an ignored path", async (context) => {
        const uploads: (string | null)[] = [];
        const { client, disk } = await fixture(
            { "hidden.md": { id: "note", text: "text" } },
            {
                observePut: (id, request) => {
                    assert.equal(id, testId("note"));
                    uploads.push(request.path);
                }
            },
            (state) => {
                state.headEventId = parseVaultUpdateId(1);
                state.stateTag = parseStateTag("1:h");
                setSyncBase(state, vaultDoc("note", "hidden.md", 1, "text"));
            }
        );
        context.after(async () => client.destroy());

        const stat = disk.stat.bind(disk);
        context.mock.method(disk, "stat", async (path: string) => {
            const info = await stat(path);
            return info && { ...info, localId: "stable" };
        });

        await client.start();
        await client.setSettings({ ignorePatterns: ["hidden.md"] });

        await disk.userRename("hidden.md", "visible.md");
        client.syncLocallyUpdatedFiles(["hidden.md", "visible.md"]);
        await client.waitUntilFinished();
        await client.setSettings({ ignorePatterns: [] });

        assert.deepEqual(uploads, ["visible.md"]);
        assert.equal(client.documentCount, 1);
        assert.equal(
            client.getSyncedDocument("visible.md", "stable")?.documentId,
            testId("note")
        );
    });

    it("avoids ignored names even for temporary server moves", async (context) => {
        const uploads: (string | null)[] = [];
        const { client, persistence } = await fixture(
            { "a.md": { id: "a", text: "A" }, "b.md": { id: "b", text: "B" } },
            {
                observePut: (_, request) => {
                    uploads.push(request.path);
                }
            },
            (state) => {
                state.headEventId = parseVaultUpdateId(2);
                state.stateTag = parseStateTag("2:h");
                setSyncBase(state, vaultDoc("a", "b.md", 1, "A"));
                setSyncBase(state, vaultDoc("b", "a.md", 2, "B"));
            }
        );
        context.after(async () => client.destroy());
        await client.setSettings({ ignorePatterns: ["**/*conflict*"] });

        await client.start();

        assert.equal(uploads.length, 3);
        assert.ok(
            uploads.every((path) => path !== null && !path.includes("conflict"))
        );

        const remote = persistence.snapshot().sync?.remoteDocs;
        assert.equal(remote?.[testId("a")]?.path, "a.md");
        assert.equal(remote[testId("b")]?.path, "b.md");
    });

    it("applies ignore patterns to generated conflict names before upload", async (context) => {
        const uploads: string[] = [];
        const { client, disk } = await fixture(
            { "doc.md": { id: "local", text: "local" }, "other.md": "other" },
            {
                getDocumentVersionContent: async () => bytes("peer"),
                observePut: (_, request) => {
                    assert.ok(request.path !== null);
                    uploads.push(request.path);
                }
            },
            (state) => {
                state.headEventId = parseVaultUpdateId(1);
                state.stateTag = parseStateTag("1:h");
                state.remoteDocs[testId("peer")] = vaultDoc("peer", "doc.md", 1, "peer");
            }
        );
        context.after(async () => client.destroy());
        await client.setSettings({ ignorePatterns: ["**/*conflict*"] });

        await client.start();
        client.requestSync();
        await client.waitUntilFinished();

        const conflict = `doc (conflict ${testId("local")}).md`;
        assert.deepEqual(uploads, ["other.md"]);
        assert.deepEqual(disk.userFiles().get(conflict), bytes("local"));
        assert.deepEqual(disk.userFiles().get("doc.md"), bytes("peer"));

        await client.setSettings({ ignorePatterns: [] });

        assert.deepEqual(uploads, ["other.md", conflict]);
    });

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
            { "a.md": { id: "a", text: "v1" }, "b.md": "untouched" },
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
        f.client.syncLocallyUpdatedFiles(["a.md"]);
        await f.client.waitUntilFinished();

        assert.equal(notModifiedResponses >= 1, true);
        assert.equal(readPaths.includes("b.md"), false);

        const saved = f.persistence.snapshot().sync;

        assert.equal(saved?.headEventId, 3);
        assert.equal(saved.docs[testId("a")]?.baseVersion, 3);
        assert.equal(saved.docs[testId("a")]?.baseContent?.version, 3);
        assert.equal(saved.docs[testId("a")]?.baseContent?.hash, await hash(bytes("v2")));
        assert.equal(
            f.client.getDocumentSyncingStatus("a.md"),
            DocumentSyncStatus.UP_TO_DATE
        );
    });

    it("saves only the edited document at scan, upload and acknowledgement", async (context) => {
        const { client, disk, persistence } = await fixture({
            "a.md": { id: "a", text: "before" },
            "b.md": "untouched"
        });
        context.after(async () => client.destroy());
        await client.start();

        const provider: MetadataPersistenceProvider = persistence;
        const save = context.mock.method(provider, "save");
        const edited = bytes("after");
        const digest = await hash(edited);

        await disk.userWrite("a.md", edited);
        client.syncLocallyUpdatedFiles(["a.md"]);
        await client.waitUntilFinished();

        const commits = save.mock.calls.map(({ arguments: [data, ids] }) => {
            assert.deepEqual(ids, new Set([testId("a")]));
            assert.equal(data.sync?.docs[testId("a")]?.observedHash, digest);

            return data.sync;
        });
        const [scan, sending, acknowledged] = commits;

        assert.equal(commits.length, 3);
        assert.equal(scan?.inFlight, undefined);
        const operation = sending?.inFlight?.[testId("a")];
        assert.equal(operation?.kind, "upload");
        assert.equal(operation.hash, digest);
        assert.equal(acknowledged?.inFlight, undefined);
        assert.equal(acknowledged?.docs[testId("a")]?.baseContent?.hash, digest);

        client.requestSync();
        await client.waitUntilFinished();

        assert.equal(save.mock.callCount(), 3);
    });

    it("creates, renames, edits, and deletes files atomically via PUT /documents", async (context) => {
        const f = await fixture({});
        context.after(async () => f.client.destroy());

        await f.client.start();

        await f.disk.userWrite("new.md", bytes("v1"));
        f.client.syncLocallyUpdatedFiles(["new.md"]);
        await f.client.waitUntilFinished();

        const savedAfterCreate = f.persistence.snapshot().sync;
        const [id] = documentKeys(savedAfterCreate?.remoteDocs ?? {});

        assert.ok(id !== undefined);
        assert.equal(savedAfterCreate?.headEventId, 1);
        assert.equal(savedAfterCreate.docs[id]?.baseVersion, 1);
        assert.equal(savedAfterCreate.docs[id].baseContent?.version, 1);
        assert.equal(savedAfterCreate.remoteDocs[id]?.path, "new.md");

        // Pure local rename -> single rename-only PUT (no content payload).
        await f.disk.userRename("new.md", "moved.md");

        f.client.syncLocallyUpdatedFiles(["new.md", "moved.md"]);

        await f.client.waitUntilFinished();

        const savedAfterMove = f.persistence.snapshot().sync;

        assert.equal(savedAfterMove?.headEventId, 2);
        assert.equal(savedAfterMove.remoteDocs[id]?.path, "moved.md");
        assert.equal(savedAfterMove.remoteDocs[id].contentVersion, 1);

        // Local edit -> single PUT advancing contentVersion.
        await f.disk.userWrite("moved.md", bytes("v2"));
        f.client.syncLocallyUpdatedFiles(["moved.md"]);
        await f.client.waitUntilFinished();

        assert.equal(f.persistence.snapshot().sync?.headEventId, 3);
        assert.equal(
            f.persistence.snapshot().sync?.remoteDocs[id]?.contentVersion,
            3
        );

        // Local delete -> single delete PUT clearing remoteDocs.
        await f.disk.userDelete("moved.md");
        f.client.syncLocallyUpdatedFiles(["moved.md"]);
        await f.client.waitUntilFinished();

        assert.equal(f.persistence.snapshot().sync?.headEventId, 4);
        assert.equal(f.persistence.snapshot().sync?.remoteDocs[id], undefined);
    });

    it("syncs a large batch of local deletions in one pass", async (context) => {
        const paths = Array.from({ length: 20 }, (_, i) => `notes/${i}.md`);
        const { client, disk, persistence } = await fixture(
            Object.fromEntries(paths.map((path) => [path, path]))
        );
        context.after(async () => client.destroy());
        await client.start();

        for (const path of paths) {
            await disk.userDelete(path);
        }

        client.syncLocallyUpdatedFiles(paths);
        await client.waitUntilFinished();

        const state = persistence.snapshot().sync;

        assert.equal(state?.headEventId, paths.length * 2);
        assert.deepEqual(state.remoteDocs, {});
        assert.equal(client.documentCount, 0);
    });

    it("refreshes a gap after a delete before sending the next write", async (context) => {
        const requests: string[] = [];
        let deleted = false;
        const f = await fixture(
            { "old.md": { id: "old", text: "old" } },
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
                state.headEventId = parseVaultUpdateId(1);
                state.stateTag = parseStateTag("1:old");
                setSyncBase(state, vaultDoc("old", "old.md", 1, "old"));
            }
        );
        context.after(async () => f.client.destroy());
        await f.disk.userDelete("old.md");
        await f.disk.userWrite("old.md/new.md", bytes("new"));

        await f.client.start();

        assert.deepEqual(requests, ["delete", "snapshot", "old.md/new.md"]);
        assert.deepEqual(f.disk.userFiles().get("peer.md"), bytes("peer"));

        const state = f.persistence.snapshot().sync;
        assert.equal(state?.stateTag, "4:new");
        assert.equal(state.pendingStateTag, undefined);
        assert.equal(state.inFlight, undefined);
    });

    it("parks a swap at a path freed by an earlier delete in the same pass", async (context) => {
        const sentPaths: { id: string; path: string | null }[] = [];
        const parking = parseRelativePath(`a (conflict ${testId("b")}).md`);

        const swapped = await fixture(
            {
                "b.md": { id: "b", text: "alpha" },
                "a.md": { id: "a", text: "beta" }
            },
            {
                observePut: (id, { path }) => {
                    sentPaths.push({ id, path });
                }
            },
            (initial) => {
                initial.headEventId = parseVaultUpdateId(3);
                initial.stateTag = parseStateTag("3:h");
                initial.remoteDocs = {
                    [testId("a")]: vaultDoc("a", "a.md", 1, "alpha"),
                    [testId("b")]: vaultDoc("b", "b.md", 2, "beta"),
                    [testId("c")]: vaultDoc("c", parking, 3, "gone")
                };

                const a = initial.docs[testId("a")];
                const b = initial.docs[testId("b")];
                assert.ok(a?.observedHash !== undefined);
                assert.ok(b?.observedHash !== undefined);

                initial.docs = {
                    [testId("a")]: {
                        ...b,
                        basePath: parseRelativePath("a.md"),
                        baseVersion: parseVaultUpdateId(1),
                        baseContent: { version: parseVaultUpdateId(1), hash: b.observedHash }
                    },
                    [testId("b")]: {
                        ...a,
                        basePath: parseRelativePath("b.md"),
                        baseVersion: parseVaultUpdateId(2),
                        baseContent: { version: parseVaultUpdateId(2), hash: a.observedHash }
                    },
                    [testId("c")]: {
                        basePath: parking,
                        baseVersion: parseVaultUpdateId(3),
                        baseContent: { version: parseVaultUpdateId(3), hash: testHash("gone") }
                    }
                };
            }
        );
        context.after(async () => swapped.client.destroy());

        await swapped.client.start();

        assert.deepEqual(sentPaths, [
            { id: testId("c"), path: null },
            { id: testId("b"), path: parking },
            { id: testId("a"), path: "b.md" },
            { id: testId("b"), path: "a.md" }
        ]);

        const remote = swapped.persistence.snapshot().sync?.remoteDocs;
        assert.equal(remote?.[testId("c")], undefined);
        assert.equal(remote?.[testId("a")]?.path, "b.md");
        assert.equal(remote[testId("b")]?.path, "a.md");

        const moves = swapped.client.history.entries
            .map((entry) => entry.details)
            .filter((details) => details.type === SyncType.MOVE);
        assert.deepEqual(moves, [
            { type: SyncType.MOVE, movedFrom: "b.md", relativePath: "a.md" },
            { type: SyncType.MOVE, movedFrom: "a.md", relativePath: "b.md" }
        ]);
    });
});
