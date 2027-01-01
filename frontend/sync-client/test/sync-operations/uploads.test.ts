import {
    parseStateTag,
    parseVaultUpdateId,
    parseRelativePath,
    documentKeys
} from "../../src/domain";
import { testId, testHash } from "../values";
import type { FakeServerHandlers } from "../memory-server";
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
import { pathsConflict } from "../../src/utils/portable-path";
import { DocumentSyncStatus } from "../../src/sync-client";
import { SyncType } from "../../src/tracing/sync-history";
import { SyncError } from "../../src/errors/errors";

describe("Publishing local changes", () => {
    it("keeps the receipt when the server acknowledges a new PUT with an old event", async (context) => {
        const { client, persistence } = await fixture(
            { "a.md": { id: "a", text: "new" } },
            {
                getVaultSnapshot: async () => ({
                    headEventId: 2,
                    stateTag: "2:head",
                    documents: []
                }),
                putDocument: async (id) => ({
                    type: "Accepted",
                    document: vaultDoc(id, "a.md", 1, "new"),
                    stateTag: "1:old"
                })
            }
        );
        context.after(async () => client.destroy());

        await assert.rejects(client.start(), /Upload returned an old event/u);

        const saved = persistence.snapshot().sync;
        assert.equal(saved?.stateTag, "2:head");
        assert.equal(saved.inFlight?.[testId("a")]?.kind, "upload");
        assert.deepEqual(saved.remoteDocs, {});
    });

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
                        throw tooLarge("a.bin");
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
        assert.equal(
            persistence.snapshot().sync?.remoteDocs[testId("small")]?.version,
            1
        );
        assert.equal(persistence.snapshot().sync?.inFlight, undefined);

        reject = false;
        await disk.userWrite("a.bin", bytes("ok"));
        client.syncLocallyUpdatedFiles(["a.bin"]);
        await client.waitUntilFinished();

        assert.deepEqual(uploads, ["large", "small", "large"].map(testId));
        assert.equal(
            persistence.snapshot().sync?.remoteDocs[testId("large")]?.version,
            2
        );
    });

    it("keeps the document ID when a tracked hidden file moves", async (context) => {
        const uploads: (string | null)[] = [];
        const { client, disk } = await fixture(
            { ".hidden.md": { id: "note", text: "text" } },
            {
                observePut: (id, request) => {
                    assert.equal(id, testId("note"));
                    uploads.push(request.path);
                }
            },
            (state) => {
                state.headEventId = parseVaultUpdateId(1);
                state.stateTag = parseStateTag("1:h");
                setSyncBase(state, vaultDoc("note", ".hidden.md", 1, "text"));
            }
        );
        context.after(async () => client.destroy());

        const stat = disk.stat.bind(disk);
        context.mock.method(disk, "stat", async (path: string) => {
            const info = await stat(path);
            return info && { ...info, localId: "stable" };
        });

        await client.start();

        await disk.userRename(".hidden.md", "visible.md");
        client.syncLocallyUpdatedFiles([".hidden.md", "visible.md"]);
        await client.waitUntilFinished();

        assert.deepEqual(uploads, ["visible.md"]);
        assert.equal(client.documentCount, 1);
        assert.equal(
            client.getSyncedDocument("visible.md", "stable")?.documentId,
            testId("note")
        );
    });

    it("uses one temporary server move to swap two files", async (context) => {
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

        await client.start();

        assert.equal(uploads.length, 3);
        assert.match(uploads[0] ?? "", /conflict/u);

        const remote = persistence.snapshot().sync?.remoteDocs;
        assert.equal(remote?.[testId("a")]?.path, "a.md");
        assert.equal(remote[testId("b")]?.path, "b.md");
    });

    it("uploads a generated conflict copy exactly once", async (context) => {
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
                state.remoteDocs[testId("peer")] = vaultDoc(
                    "peer",
                    "doc.md",
                    1,
                    "peer"
                );
            }
        );
        context.after(async () => client.destroy());

        await client.start();
        client.requestSync();
        await client.waitUntilFinished();

        const conflict = `doc (conflict ${testId("local")}).md`;
        assert.deepEqual(uploads.sort(), [conflict, "other.md"]);
        assert.deepEqual(disk.userFiles().get(conflict), bytes("local"));
        assert.deepEqual(disk.userFiles().get("doc.md"), bytes("peer"));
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
        assert.equal(
            saved.docs[testId("a")]?.baseContent?.hash,
            await hash(bytes("v2"))
        );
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
        assert.equal(
            acknowledged?.docs[testId("a")]?.baseContent?.hash,
            digest
        );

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

    it("keeps a blocker and its dependent moves intact when an edited move is rejected", async (context) => {
        const handlers: FakeServerHandlers = {};
        const { client, disk, persistence } = await fixture(
            {
                "blocked.md": { id: "blocked", text: "keep" },
                "first.md": { id: "first", text: "first" },
                "second.md": { id: "second", text: "second" },
                "third.md": { id: "third", text: "third" }
            },
            handlers
        );
        context.after(async () => client.destroy());

        const stat = disk.stat.bind(disk);
        const identities = new Map<string, string>();
        context.mock.method(disk, "stat", async (path: string) => {
            const info = await stat(path);
            return info && { ...info, localId: identities.get(path) ?? path };
        });

        await client.start();
        const original = persistence.snapshot().sync;
        const destination = "blocked.md/first.md";

        await disk.userDelete("blocked.md");
        await disk.userRename("first.md", destination);
        await disk.userWrite(destination, bytes("too large"));
        await disk.userRename("second.md", "first.md");
        await disk.userRename("third.md", "second.md");

        identities.set(destination, "first.md");
        identities.set("first.md", "second.md");
        identities.set("second.md", "third.md");

        const attempts: string[] = [];
        handlers.putDocument = async (id, request): Promise<never> => {
            attempts.push(id);
            assert.ok(request.path !== null);
            assert.ok(!pathsConflict(request.path, "blocked.md"));
            assert.equal(
                request.parentVersionId,
                original?.remoteDocs[testId("first")]?.version
            );
            assert.deepEqual(request.content, bytes("too large"));

            throw tooLarge(request.path);
        };

        client.requestSync();
        await assert.rejects(client.waitUntilFinished(), /413/);

        const rejected = persistence.snapshot().sync;
        assert.deepEqual(attempts, [testId("first")]);
        assert.deepEqual(client.lastFailure, tooLarge(destination).failure);
        assert.deepEqual(rejected?.remoteDocs, original?.remoteDocs);
        assert.equal(rejected?.inFlight, undefined);

        delete handlers.putDocument;
        await disk.userWrite(destination, bytes("edited"));
        client.requestSync();
        await client.waitUntilFinished();

        const remote = persistence.snapshot().sync?.remoteDocs;
        assert.equal(remote?.[testId("blocked")], undefined);
        assert.equal(remote?.[testId("first")]?.path, destination);
        assert.equal(remote[testId("first")]?.contentHash, testHash("edited"));
        assert.equal(remote[testId("second")]?.path, "first.md");
        assert.equal(remote[testId("third")]?.path, "second.md");
    });

    it("allows a same-scan deletion when a rejected creation has a distinct stable ID", async (context) => {
        const requests: (string | null)[] = [];
        const { client, disk, persistence } = await fixture(
            { "old.md": { id: "old", text: "old" } },
            {
                observePut: (_, { path }) => {
                    requests.push(path);
                    if (path === "new.md") {
                        throw tooLarge(path);
                    }
                }
            }
        );
        context.after(async () => client.destroy());

        const stat = disk.stat.bind(disk);
        context.mock.method(disk, "stat", async (path: string) => {
            const info = await stat(path);
            return (
                info && { ...info, localId: path === "old.md" ? "old" : "new" }
            );
        });

        await client.start();

        await disk.userDelete("old.md");
        await disk.userWrite("new.md", bytes("too large"));
        client.requestSync();
        await assert.rejects(client.waitUntilFinished(), /413/);

        assert.deepEqual(requests, ["old.md", "new.md", null]);
        assert.deepEqual(persistence.snapshot().sync?.remoteDocs, {});
        assert.deepEqual(disk.userFiles().get("new.md"), bytes("too large"));
    });

    it("refreshes a gap after a delete before renaming the uploaded replacement", async (context) => {
        const requests: string[] = [];
        let parked: ReturnType<typeof vaultDoc> | undefined = undefined;
        let deleted = false;

        const f = await fixture(
            { "old.md": { id: "old", text: "old" } },
            {
                getVaultSnapshot: async (etag, checkpoint) => {
                    if (!deleted) {
                        return undefined;
                    }

                    assert.equal(etag, null);
                    assert.equal(checkpoint, "4:deleted");
                    assert.ok(parked);
                    requests.push("snapshot");

                    return {
                        headEventId: 4,
                        stateTag: "4:deleted",
                        documents: [
                            parked,
                            vaultDoc("peer", "peer.md", 3, "peer")
                        ]
                    };
                },
                getDocumentVersionContent: async () => bytes("peer"),
                putDocument: async (id, request) => {
                    if (!parked) {
                        assert.ok(request.path !== null);
                        assert.ok(!pathsConflict(request.path, "old.md"));
                        assert.equal(request.baseStateTag, "1:old");
                        assert.equal(request.parentVersionId, null);
                        assert.deepEqual(request.content, bytes("new"));

                        parked = vaultDoc(id, request.path, 2, "new");
                        requests.push("upload");

                        return {
                            type: "Accepted",
                            document: parked,
                            stateTag: "2:parked"
                        };
                    }

                    assert.equal(request.content, undefined);
                    if (request.path === null) {
                        assert.equal(id, testId("old"));
                        assert.equal(request.parentVersionId, 1);
                        assert.equal(request.baseStateTag, "2:parked");

                        requests.push("delete");
                        deleted = true;

                        return {
                            type: "Deleted",
                            documentId: id,
                            vaultUpdateId: 4,
                            stateTag: "4:deleted"
                        };
                    }

                    assert.equal(id, parked.documentId);
                    assert.equal(request.parentVersionId, 2);
                    assert.equal(request.baseStateTag, "4:deleted");
                    requests.push(request.path);

                    return {
                        type: "Accepted",
                        document: vaultDoc(id, request.path, 5, "new", 2),
                        stateTag: "5:new"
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

        assert.deepEqual(requests, [
            "upload",
            "delete",
            "snapshot",
            "old.md/new.md"
        ]);
        assert.deepEqual(f.disk.userFiles().get("peer.md"), bytes("peer"));

        const state = f.persistence.snapshot().sync;
        assert.equal(state?.stateTag, "5:new");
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
                        baseContent: {
                            version: parseVaultUpdateId(1),
                            hash: b.observedHash
                        }
                    },
                    [testId("b")]: {
                        ...a,
                        basePath: parseRelativePath("b.md"),
                        baseVersion: parseVaultUpdateId(2),
                        baseContent: {
                            version: parseVaultUpdateId(2),
                            hash: a.observedHash
                        }
                    },
                    [testId("c")]: {
                        kind: "absent",
                        basePath: parking,
                        baseVersion: parseVaultUpdateId(3),
                        baseContent: {
                            version: parseVaultUpdateId(3),
                            hash: testHash("gone")
                        }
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

function tooLarge(path: string): SyncError {
    return new SyncError("HTTP 413", {
        kind: "storage",
        action: "reduceFileSize",
        retry: "nextSync",
        status: 413,
        path
    });
}
