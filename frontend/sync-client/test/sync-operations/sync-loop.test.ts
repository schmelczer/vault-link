import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    createClientFixture as fixture,
    bytes,
    vaultDoc
} from "../test-helpers";
import { SyncService } from "../../src/services/sync-service";
import { hash } from "../../src/utils/content-utils";
import { DocumentSyncStatus, SyncAttemptStatus } from "../../src/sync-client";
import type { VaultDocument } from "../../src/services/types/VaultDocument";

describe("SyncClient sync loop", () => {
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

    it("lets a status listener wait for requests coalesced during a pass", async (context) => {
        let snapshots = 0;

        const f = await fixture(
            {},
            {
                getVaultSnapshot: async () => {
                    snapshots++;

                    if (snapshots === 1) {
                        f.client.requestSync();
                        f.client.requestSync();
                    }

                    return undefined;
                }
            }
        );
        context.after(async () => f.client.destroy());

        const observed: Promise<number>[] = [];

        f.client.onSyncAttemptStatusChanged.add((status) => {
            if (status === SyncAttemptStatus.SYNCING) {
                observed.push(
                    f.client.waitUntilFinished().then(() => snapshots)
                );
            }
        });

        await f.client.start();

        assert.equal(observed.length, 1);
        assert.equal(await observed[0], 2);
    });

    it("starts disabled and picks up local changes when enabled", async (context) => {
        const { client, disk } = await fixture({});
        context.after(async () => client.destroy());

        await client.setSetting("isSyncEnabled", false);
        await client.start();

        await assert.rejects(client.start(), /already been started/u);

        await disk.userWrite("a.md", bytes("new"));
        client.syncLocallyUpdatedFile({ relativePath: "a.md" });
        await client.waitUntilFinished();

        assert.equal(client.documentCount, 0);
        assert.equal(
            client.getDocumentSyncingStatus("a.md"),
            DocumentSyncStatus.SYNCING_IS_DISABLED
        );

        await client.setSetting("isSyncEnabled", true);

        assert.equal(
            client.getDocumentSyncingStatus("a.md"),
            DocumentSyncStatus.UP_TO_DATE
        );
    });

    it("recovers a lost upload acknowledgement without overwriting a newer offline local edit", async (context) => {
        const v1 = "line1\n";
        const v2 = "line1\nline2\n";
        const v3 = "line1\nline2\nline3\n";

        const h1 = await hash(bytes(v1));
        const h2 = await hash(bytes(v2));
        const h3 = await hash(bytes(v3));

        const uploaded: { parentVersionId: number | null; content?: string }[] =
            [];
        let serverVersion = 2;

        const f = await fixture(
            { "a.md": v3 },
            {
                getVaultSnapshot: async (ifNoneMatch) => {
                    if (ifNoneMatch === `"${serverVersion}:h"`) {
                        return undefined;
                    }

                    return {
                        headEventId: serverVersion,
                        stateTag: `${serverVersion}:h`,
                        documents: [vaultDoc("a", "a.md", serverVersion, v2)]
                    };
                },
                getUploadStatus: async (query) => {
                    assert.deepEqual(query, {
                        documentId: "a",
                        requestId: "req-v2",
                        baseStateTag: "2:h"
                    });

                    return { version: 2, hasHistory: true };
                },
                getDocumentVersionContent: async () =>
                    assert.fail("Recovery should use the saved upload hash"),
                putDocument: async (id, req) => {
                    assert.equal(req.baseStateTag, "2:h");
                    assert.ok(req.content instanceof Uint8Array);

                    uploaded.push({
                        parentVersionId: req.parentVersionId,
                        content: Buffer.from(req.content).toString()
                    });
                    serverVersion = 3;

                    return {
                        type: "Accepted",
                        document: vaultDoc(id, req.path ?? "a.md", 3, v3),
                        stateTag: "3:h"
                    };
                }
            },
            (initial) => {
                initial.headEventId = 1;
                initial.stateTag = "1:h";

                initial.remoteDocs.a = {
                    path: "a.md",
                    version: 1,
                    contentVersion: 1,
                    userId: "u",
                    contentSize: bytes(v1).length
                };

                initial.docs.a = {
                    basePath: "a.md",
                    baseVersion: 1,
                    path: "a.md",
                    observedHash: h3,
                    baseContent: { version: 1, hash: h1 }
                };

                // Client previously sent v2 (h2) on top of v1, and server committed it as v2
                // before the response arrived; user then edited locally to v3 (h3).
                initial.inFlight = {
                    a: {
                        kind: "upload",
                        baseStateTag: "1:h",
                        requestId: "req-v2",
                        parentVersion: 1,
                        path: "a.md",
                        hash: h2
                    }
                };
            }
        );
        context.after(async () => f.client.destroy());

        await f.client.start();

        assert.deepEqual(f.disk.userFiles().get("a.md"), bytes(v3));
        assert.deepEqual(uploaded, [{ parentVersionId: 2, content: v3 }]);
        assert.equal(f.persistence.snapshot().sync?.headEventId, 3);
        assert.equal(f.persistence.snapshot().sync?.inFlight, undefined);
    });

    it("ignores WebSocket vaultChanged echoes already at or behind headEventId", async (context) => {
        let snapshotCalls = 0;
        let listCalls = 0;

        const f = await fixture(
            { "a.md": "hello" },
            {
                getVaultSnapshot: async () => {
                    snapshotCalls++;
                    return undefined;
                }
            }
        );
        context.after(async () => f.client.destroy());

        await f.client.start();
        assert.equal(f.persistence.snapshot().sync?.headEventId, 1);

        f.disk.boundary = (label): void => {
            if (label.startsWith("read:list:")) {
                listCalls++;
            }
        };

        const snapshotsBefore = snapshotCalls;
        f.emitVaultChanged(1);

        await f.client.waitUntilFinished();

        assert.equal(snapshotCalls, snapshotsBefore);
        assert.equal(listCalls, 0);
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

    it("fetches only edited peer documents, defers oversized heads, and skips download on remote rename-only", async (context) => {
        const files = Object.fromEntries(
            Array.from({ length: 50 }, (_, i) => [`note-${i}.md`, "original"])
        );
        const serverDocs = new Map<string, VaultDocument>();

        for (let i = 0; i < 50; i++) {
            serverDocs.set(
                `note-${i}`,
                vaultDoc(`note-${i}`, `note-${i}.md`, 1, "original")
            );
        }

        // note-9 has an oversized remote version 2.
        serverDocs.set("note-9", {
            ...vaultDoc("note-9", "note-9.md", 2, ""),
            contentSize: 20 * 1024 * 1024
        });

        let headEventId = 2;
        const fetched: number[] = [];

        const f = await fixture(
            files,
            {
                getVaultSnapshot: async (ifNoneMatch) => {
                    const tag = `${headEventId}:h`;
                    if (ifNoneMatch === `"${tag}"`) {
                        return undefined;
                    }

                    return {
                        headEventId,
                        stateTag: tag,
                        documents: [...serverDocs.values()]
                    };
                },
                getDocumentVersionContent: async ({ vaultUpdateId }) => {
                    fetched.push(vaultUpdateId);
                    return bytes("updated");
                }
            },
            (initial) => {
                initial.headEventId = 2;
                initial.stateTag = "2:h";

                for (const [id, doc] of Object.entries(initial.docs)) {
                    assert.ok(doc.observedHash !== undefined);
                    assert.ok(doc.path !== undefined);

                    doc.basePath = doc.path;
                    doc.baseVersion = 1;
                    doc.baseContent = { version: 1, hash: doc.observedHash };

                    const srv = serverDocs.get(id);
                    assert.ok(srv);

                    initial.remoteDocs[id] = {
                        path: srv.path,
                        version: srv.version,
                        contentVersion: srv.contentVersion,
                        userId: srv.userId,
                        contentSize: srv.contentSize
                    };
                }
            }
        );
        context.after(async () => f.client.destroy());
        await f.client.setSetting("maxFileSizeMB", 10);

        await f.client.start();

        assert.deepEqual(fetched, []);

        // Peer edits note-7 -> only version 3 is fetched.
        headEventId = 3;
        serverDocs.set("note-7", vaultDoc("note-7", "note-7.md", 3, "updated"));
        f.client.requestSync();

        await f.client.waitUntilFinished();

        assert.deepEqual(fetched, [3]);
        assert.deepEqual(f.disk.userFiles().get("note-7.md"), bytes("updated"));
        assert.equal(f.persistence.snapshot().sync?.headEventId, 3);

        // Peer renames note-5 without editing content -> ZERO content downloads!
        headEventId = 4;
        serverDocs.set(
            "note-5",
            vaultDoc("note-5", "renamed-5.md", 4, "original", 1)
        );

        f.client.requestSync();
        await f.client.waitUntilFinished();

        assert.deepEqual(fetched, [3]);
        assert.deepEqual(
            f.disk.userFiles().get("renamed-5.md"),
            bytes("original")
        );
        assert.equal(f.disk.userFiles().has("note-5.md"), false);
        assert.equal(
            f.persistence.snapshot().sync?.docs["note-5"]?.baseVersion,
            4
        );

        // Peer shrinks note-9 to a small version 5 -> now fetched.
        headEventId = 5;
        serverDocs.set("note-9", vaultDoc("note-9", "note-9.md", 5, "updated"));
        f.client.requestSync();

        await f.client.waitUntilFinished();

        assert.deepEqual(fetched, [3, 5]);
        assert.deepEqual(f.disk.userFiles().get("note-9.md"), bytes("updated"));
        assert.equal(f.persistence.snapshot().sync?.headEventId, 5);
    });

    it("refreshes the snapshot before retrying a download across a restore", async (context) => {
        const reads: (string | null)[] = [];

        const f = await fixture(
            {},
            {
                getVaultSnapshot: async () => ({
                    headEventId: 2,
                    stateTag: reads.length === 0 ? "2:old" : "2:restored",
                    documents: [vaultDoc("a", "a.md", 2, "new")]
                }),
                getDocumentVersionContent: async ({ baseStateTag }) => {
                    reads.push(baseStateTag);

                    if (baseStateTag === "2:old") {
                        return Response.json(
                            { errorType: "HistoryReset" },
                            { status: 409 }
                        );
                    }

                    assert.equal(baseStateTag, "2:restored");
                    return bytes("new");
                }
            }
        );
        context.after(async () => f.client.destroy());

        await assert.rejects(f.client.start(), /HTTP 409/u);
        assert.equal(f.disk.userFiles().size, 0);

        f.client.requestSync();
        await f.client.waitUntilFinished();

        assert.deepEqual(reads, ["2:old", "2:restored"]);
        assert.deepEqual(f.disk.userFiles().get("a.md"), bytes("new"));
        assert.equal(f.persistence.snapshot().sync?.stateTag, "2:restored");
    });

    it("applies each download before fetching the next and resumes after a later download fails", async (context) => {
        let failSecondDownload = true;
        const downloads: string[] = [];

        const f = await fixture(
            {},
            {
                getVaultSnapshot: async (ifNoneMatch) =>
                    ifNoneMatch === '"2:h"'
                        ? undefined
                        : {
                              headEventId: 2,
                              stateTag: "2:h",
                              documents: [
                                  vaultDoc("a", "a.md", 1, "alpha"),
                                  vaultDoc("b", "b.md", 2, "beta")
                              ]
                          },
                getDocumentVersionContent: async ({ documentId }) => {
                    downloads.push(documentId);

                    if (documentId === "a") {
                        return bytes("alpha");
                    }

                    assert.deepEqual(
                        f.disk.userFiles().get("a.md"),
                        bytes("alpha")
                    );

                    if (failSecondDownload) {
                        throw new Error("second download failed");
                    }

                    return bytes("beta");
                },
                putDocument: async (id) => {
                    throw new Error(`Unexpected upload of ${id}`);
                }
            }
        );
        context.after(async () => f.client.destroy());

        const config = context.mock.method(SyncService.prototype, "getConfig");

        await assert.rejects(f.client.start(), /second download failed/u);

        assert.equal(config.mock.callCount(), 1);
        assert.deepEqual(downloads, ["a", "b"]);
        assert.equal(f.persistence.snapshot().sync?.docs.a?.path, "a.md");

        failSecondDownload = false;
        f.client.requestSync();

        await f.client.waitUntilFinished();

        assert.equal(config.mock.callCount(), 2);
        assert.deepEqual(downloads, ["a", "b", "b"]);
        assert.deepEqual(f.disk.userFiles().get("b.md"), bytes("beta"));
        assert.deepEqual(
            Object.keys(f.persistence.snapshot().sync?.docs ?? {}).sort(),
            ["a", "b"]
        );
    });

    it("replans a concurrent editor change and recovers the exact merge after a failed final save", async (context) => {
        const original = "alpha\nmiddle\nomega\n";
        const remote = "alpha\nmiddle\nREMOTE\n";
        const merged = "LOCAL\nmiddle with live edit\nREMOTE\n";
        const path = "note.md";
        let published = false;
        const uploaded: string[] = [];

        const originalHash = await hash(bytes(original));

        const f = await fixture(
            { [path]: original },
            {
                getVaultSnapshot: async (ifNoneMatch) => {
                    const head = published ? 2 : 1;
                    const tag = `${head}:h`;

                    if (ifNoneMatch === `"${tag}"`) {
                        return undefined;
                    }

                    return {
                        headEventId: head,
                        stateTag: tag,
                        documents: [
                            vaultDoc(
                                "note",
                                path,
                                head,
                                published ? remote : original
                            )
                        ]
                    };
                },
                getDocumentVersionContent: async ({ vaultUpdateId }) =>
                    bytes(vaultUpdateId === 1 ? original : remote),
                putDocument: async (
                    id,
                    { content, parentVersionId, path: p }
                ) => {
                    assert.equal(parentVersionId, 2);
                    assert.equal(p, path);
                    assert.ok(content instanceof Uint8Array);

                    uploaded.push(Buffer.from(content).toString());

                    return {
                        type: "Accepted",
                        document: vaultDoc(id, path, 3, merged),
                        stateTag: "3:h"
                    };
                }
            },
            (initial) => {
                initial.headEventId = 1;
                initial.stateTag = "1:h";

                initial.remoteDocs.note = {
                    path,
                    version: 1,
                    contentVersion: 1,
                    userId: "u",
                    contentSize: bytes(original).length
                };

                assert.ok(initial.docs.note);

                initial.docs.note.basePath = path;
                initial.docs.note.baseVersion = 1;

                initial.docs.note.baseContent = {
                    version: 1,
                    hash: originalHash
                };
            }
        );
        context.after(async () => f.client.destroy());

        await f.client.start();
        await f.disk.userWrite(path, bytes("LOCAL\nmiddle\nomega\n"));

        published = true;

        let edits = 0;
        let writes = 0;

        f.disk.boundary = async (label): Promise<void> => {
            if (label === "before:write:note.md" && edits === 0) {
                edits++;

                await f.disk.userWrite(
                    path,
                    bytes("LOCAL\nmiddle with live edit\nomega\n")
                );
            }

            if (label === "durable:write:note.md") {
                writes++;
            }
        };

        f.persistence.boundary = (label): void => {
            if (label === "before:save" && writes > 0) {
                throw new Error("failed final save");
            }
        };

        f.client.syncLocallyUpdatedFile({ relativePath: path });

        await assert.rejects(
            f.client.waitUntilFinished(),
            /failed final save/u
        );

        const durable = f.persistence.snapshot().sync;
        assert.equal(durable?.headEventId, 1);

        const pending = durable.inFlight?.note;

        assert.ok(pending?.kind === "write");
        assert.equal(pending.resultHash, await hash(bytes(merged)));
        assert.deepEqual(f.disk.userFiles().get(path), bytes(merged));
        assert.equal(writes, 1);

        f.persistence.boundary = (): void => undefined;
        await f.client.reset();

        assert.deepEqual(uploaded, [merged]);
        assert.equal(writes, 1);
        assert.equal(f.persistence.snapshot().sync?.inFlight, undefined);
        assert.equal(f.persistence.snapshot().sync?.headEventId, 3);
    });

    it("re-reads a file changed between a full scan and upload even with a coarse fingerprint", async (context) => {
        const uploads: string[] = [];

        const f = await fixture(
            { "a.md": "old" },
            {
                putDocument: async (id, { content, path }) => {
                    assert.ok(content instanceof Uint8Array);

                    uploads.push(Buffer.from(content).toString());

                    return {
                        type: "Accepted",
                        document: vaultDoc(id, path ?? "a.md", 1, "new"),
                        stateTag: "1:h"
                    };
                }
            }
        );
        context.after(async () => f.client.destroy());

        const stat = f.disk.stat.bind(f.disk);

        context.mock.method(f.disk, "stat", async (path: string) => {
            const info = await stat(path);
            return info ? { ...info, fingerprint: "constant" } : undefined;
        });

        let reads = 0;

        f.disk.boundary = async (label): Promise<void> => {
            if (label === "read:snapshot:a.md") {
                reads++;

                assert.ok(
                    reads <= 4,
                    "the retry must refresh the observed hash"
                );

                if (reads === 2) {
                    await f.disk.userWrite("a.md", bytes("new"));
                }
            }
        };

        await f.client.start();

        assert.deepEqual(uploads, ["new"]);
        assert.equal(
            f.persistence.snapshot().sync?.docs.a?.baseContent?.hash,
            await hash(bytes("new"))
        );
    });

    it("retries an edited path after its scan could not be saved", async (context) => {
        const f = await fixture({ "a.md": "v1" });
        context.after(async () => f.client.destroy());

        await f.client.start();

        const statuses: SyncAttemptStatus[] = [];

        f.client.onSyncAttemptStatusChanged.add((status) => {
            statuses.push(status);
        });

        await f.disk.userWrite("a.md", bytes("v2"));

        f.persistence.boundary = (label): void => {
            if (label === "before:save") {
                throw new Error("metadata unavailable");
            }
        };

        f.client.syncLocallyUpdatedFile({ relativePath: "a.md" });

        await assert.rejects(
            f.client.waitUntilFinished(),
            /metadata unavailable/
        );
        assert.equal(
            f.client.getDocumentSyncingStatus("a.md"),
            DocumentSyncStatus.SYNCING
        );

        f.persistence.boundary = (): void => undefined;
        f.client.requestSync();

        await f.client.waitUntilFinished();

        assert.deepEqual(statuses, [
            SyncAttemptStatus.SYNCING,
            SyncAttemptStatus.FAILED,
            SyncAttemptStatus.SYNCING,
            SyncAttemptStatus.IDLE
        ]);
        assert.deepEqual(f.persistence.snapshot().sync?.docs.a?.baseContent, {
            version: 2,
            hash: await hash(bytes("v2"))
        });
        assert.equal(
            f.client.getDocumentSyncingStatus("a.md"),
            DocumentSyncStatus.UP_TO_DATE
        );
    });

    it("keeps a second edit to the same path while saving the first observation", async (context) => {
        const f = await fixture({ "a.md": "v1" });
        context.after(async () => f.client.destroy());

        await f.client.start();

        f.persistence.boundary = async (label): Promise<void> => {
            if (label === "before:save") {
                f.persistence.boundary = (): void => undefined;

                assert.equal(
                    f.client.getDocumentSyncingStatus("a.md"),
                    DocumentSyncStatus.SYNCING
                );

                await f.disk.userWrite("a.md", bytes("v3"));
                f.client.syncLocallyUpdatedFile({ relativePath: "a.md" });
            }
        };

        await f.disk.userWrite("a.md", bytes("v2"));
        f.client.syncLocallyUpdatedFile({ relativePath: "a.md" });
        await f.client.waitUntilFinished();

        assert.equal(
            f.persistence.snapshot().sync?.docs.a?.baseContent?.hash,
            await hash(bytes("v3"))
        );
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

    it("parks one document on the server to upload a local path swap (a.md <-> b.md)", async (context) => {
        const sentPaths: { id: string; path: string | null }[] = [];
        let eventId = 2;
        const serverDocs = new Map<string, VaultDocument>([
            ["a", vaultDoc("a", "a.md", 1, "alpha")],
            ["b", vaultDoc("b", "b.md", 2, "beta")]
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
                    assert.ok(req.path !== null);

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
                initial.headEventId = 2;
                initial.stateTag = "2:h";

                initial.remoteDocs = {
                    a: {
                        path: "a.md",
                        version: 1,
                        contentVersion: 1,
                        userId: "u",
                        contentSize: 5
                    },
                    b: {
                        path: "b.md",
                        version: 2,
                        contentVersion: 2,
                        userId: "u",
                        contentSize: 4
                    }
                };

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
                    }
                };
            }
        );
        context.after(async () => swapped.client.destroy());

        await swapped.client.start();

        assert.equal(sentPaths.length, 3);
        assert.equal(serverDocs.get("a")?.path, "b.md");
        assert.equal(serverDocs.get("b")?.path, "a.md");
    });

    it("resets sync metadata and re-bootstraps when server snapshot headEventId regresses (backup restore)", async (context) => {
        let snapshotCalls = 0;

        const f = await fixture(
            { "a.md": "hello" },
            {
                getVaultSnapshot: async (ifNoneMatch) => {
                    snapshotCalls++;

                    if (ifNoneMatch === '"1:restored"') {
                        return undefined;
                    }

                    return {
                        headEventId: 1,
                        stateTag: "1:restored",
                        documents: [vaultDoc("a", "a.md", 1, "hello")]
                    };
                },
                getDocumentVersionContent: async () => bytes("hello")
            },
            (initial) => {
                initial.headEventId = 10;
                initial.stateTag = "10:old";

                initial.remoteDocs.a = {
                    path: "a.md",
                    version: 10,
                    contentVersion: 10,
                    userId: "u",
                    contentSize: 5
                };

                assert.ok(initial.docs.a?.observedHash !== undefined);

                initial.docs.a.basePath = "a.md";
                initial.docs.a.baseVersion = 10;

                initial.docs.a.baseContent = {
                    version: 10,
                    hash: initial.docs.a.observedHash
                };
            }
        );
        context.after(async () => f.client.destroy());

        await f.client.start();

        assert.equal(snapshotCalls, 1);
        assert.equal(f.persistence.snapshot().sync?.headEventId, 1);
        assert.equal(f.persistence.snapshot().sync?.stateTag, "1:restored");
        assert.deepEqual(f.disk.userFiles().get("a.md"), bytes("hello"));
    });

    for (const saved of ["complete snapshot", "pending acknowledgement"]) {
        it(`reconciles reused versions after a fork with a higher head and a ${saved}`, async (context) => {
            const restored = "restored";

            const f = await fixture(
                { "a.bin": "discarded" },
                {
                    getVaultSnapshot: async (etag, checkpoint) => {
                        if (checkpoint === "3:new") {
                            return undefined;
                        }

                        assert.equal(
                            etag,
                            saved === "complete snapshot"
                                ? '"2:discarded"'
                                : null
                        );
                        assert.equal(checkpoint, "2:discarded");

                        return {
                            headEventId: 3,
                            stateTag: "3:new",
                            historyReset: true,
                            documents: [vaultDoc("a", "a.bin", 2, restored)]
                        };
                    },
                    getDocumentVersionContent: async () => bytes(restored),
                    putDocument: async () =>
                        assert.fail("Stale bytes must never be uploaded")
                },
                (state) => {
                    state.headEventId = saved === "complete snapshot" ? 2 : 1;
                    state.stateTag =
                        saved === "complete snapshot"
                            ? "2:discarded"
                            : "1:common";

                    if (saved === "pending acknowledgement") {
                        state.pendingStateTag = "2:discarded";
                    }

                    state.remoteDocs.a = {
                        path: "a.bin",
                        version: 2,
                        contentVersion: 2,
                        contentSize: 9,
                        userId: "test"
                    };

                    const doc = state.docs.a;

                    assert.ok(
                        doc?.observedHash !== undefined &&
                            doc.observedHash.length > 0
                    );

                    doc.baseVersion = 2;
                    doc.baseContent = { version: 2, hash: doc.observedHash };
                    doc.basePath = "a.bin";
                }
            );
            context.after(async () => f.client.destroy());

            await f.client.start();

            assert.deepEqual(f.disk.userFiles().get("a.bin"), bytes(restored));
            assert.equal(f.persistence.snapshot().sync?.stateTag, "3:new");
            assert.equal(
                f.persistence.snapshot().sync?.pendingStateTag,
                undefined
            );
        });
    }

    it("reports a matching document as syncing until its upload receipt clears", async (context) => {
        const { client } = await fixture({ "a.md": "hello" }, {}, (state) => {
            state.headEventId = 2;
            state.stateTag = "2:h";
            state.remoteDocs.a = vaultDoc("a", "a.md", 2, "hello");
            const doc = state.docs.a;
            assert.ok(doc?.observedHash !== undefined);

            doc.basePath = "a.md";
            doc.baseVersion = 2;
            doc.baseContent = { version: 2, hash: doc.observedHash };
            state.inFlight = {
                a: {
                    kind: "upload",
                    baseStateTag: "2:h",
                    requestId: "r1",
                    parentVersion: 2,
                    path: "a.md"
                }
            };
        });
        context.after(async () => client.destroy());

        const statuses: DocumentSyncStatus[] = [];
        client.onSyncStateChanged.add(() => {
            statuses.push(client.getDocumentSyncingStatus("a.md"));
        });

        await client.start();

        assert.equal(statuses[0], DocumentSyncStatus.SYNCING);
        assert.equal(statuses.at(-1), DocumentSyncStatus.UP_TO_DATE);
    });

    it("retries the original request ID and checkpoint after unrelated commits", async (context) => {
        const docRequestIds: string[] = [];
        let failDoc = 2;

        const f = await fixture(
            { "a.md": "hello" },
            {
                getVaultSnapshot: async (etag) => {
                    if (failDoc === 2 || etag === '"2:peer"') {
                        return undefined;
                    }

                    return {
                        headEventId: 2,
                        stateTag: "2:peer",
                        documents: []
                    };
                },
                putDocument: async (id, request) => {
                    assert.equal(request.baseStateTag, "0:empty");

                    docRequestIds.push(request.requestId);

                    if (failDoc > 0) {
                        failDoc--;
                        throw new Error("offline");
                    }

                    return {
                        type: "Accepted",
                        document: vaultDoc(
                            id,
                            request.path ?? "a.md",
                            3,
                            "hello"
                        ),
                        stateTag: "3:h"
                    };
                }
            }
        );
        context.after(async () => f.client.destroy());

        // First two document attempts fail; requestId is persisted and reused.
        await assert.rejects(f.client.start(), /offline/);

        const pending = f.persistence.snapshot().sync?.inFlight?.a;

        assert.equal(pending?.kind, "upload");
        assert.ok(pending.requestId);

        f.client.requestSync();

        await assert.rejects(f.client.waitUntilFinished(), /offline/);
        assert.equal(docRequestIds.length, 2);
        assert.equal(docRequestIds[0], docRequestIds[1]);

        // Third pass commits document and clears inFlight.
        f.client.requestSync();
        await f.client.waitUntilFinished();

        assert.equal(docRequestIds.length, 3);
        assert.equal(docRequestIds[0], docRequestIds[2]);
        assert.equal(f.persistence.snapshot().sync?.inFlight, undefined);
    });
});
