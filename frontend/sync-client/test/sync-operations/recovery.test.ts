import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    createClientFixture as fixture,
    bytes,
    setSyncBase,
    vaultDoc
} from "../test-helpers";
import { hash } from "../../src/utils/content-utils";
import { DocumentSyncStatus, SyncAttemptStatus } from "../../src/sync-client";

describe("Recovering interrupted syncs", () => {
    it("repairs duplicate local IDs from a previously ignored move without deleting either server file", async (context) => {
        const { client, disk } = await fixture(
            {
                "hidden.md": { id: "old", text: "original" },
                "visible.md": { id: "new", text: "edited" }
            },
            {
                getDocumentVersionContent: async ({ documentId }) => {
                    assert.equal(documentId, "old");
                    return bytes("original");
                },
                observePut: () => assert.fail("Recovery should only download")
            },
            (state) => {
                state.headEventId = 2;
                state.stateTag = "2:h";
                setSyncBase(state, vaultDoc("old", "hidden.md", 1, "original"));
                setSyncBase(state, vaultDoc("new", "visible.md", 2, "edited"));

                for (const doc of Object.values(state.docs)) {
                    doc.localId = "same";
                }
            }
        );
        context.after(async () => client.destroy());

        await disk.userDelete("hidden.md");
        const stat = disk.stat.bind(disk);
        context.mock.method(disk, "stat", async (path: string) => {
            const info = await stat(path);
            const localId = path === "visible.md" ? "same" : "restored";
            return info && { ...info, localId };
        });
        await client.setSettings({ ignorePatterns: ["hidden.md"] });

        await client.start();

        assert.equal(disk.userFiles().size, 1);

        await client.setSettings({ ignorePatterns: [] });

        assert.deepEqual(disk.userFiles().get("visible.md"), bytes("edited"));
        assert.deepEqual(disk.userFiles().get("hidden.md"), bytes("original"));
        assert.equal(
            client.getSyncedDocument("visible.md", "same")?.documentId,
            "new"
        );
        assert.equal(
            client.getSyncedDocument("hidden.md", "restored")?.documentId,
            "old"
        );
    });

    it("recovers a parked swap even when conflict names are ignored", async (context) => {
        const f = await fixture(
            { "a.md": { id: "a", text: "A" }, "b.md": { id: "b", text: "B" } },
            { observePut: () => assert.fail("A remote swap needs no upload") },
            (state) => {
                state.headEventId = 5;
                state.stateTag = "5:h";
                setSyncBase(state, vaultDoc("a", "a.md", 1, "A"));
                setSyncBase(state, vaultDoc("b", "b.md", 2, "B"));
                state.remoteDocs.a = vaultDoc("a", "b.md", 4, "A", 1);
                state.remoteDocs.b = vaultDoc("b", "a.md", 5, "B", 2);
            }
        );
        context.after(async () => f.client.destroy());
        await f.client.setSettings({ ignorePatterns: ["**/*conflict*"] });

        f.disk.boundary = (label): void => {
            if (label.startsWith("durable:rename:")) {
                throw new Error("interrupted");
            }
        };

        await assert.rejects(f.client.start(), /interrupted/u);
        await f.client.destroy();

        f.disk.boundary = (): void => undefined;
        await f.recreateClient();
        await f.client.start();

        assert.deepEqual(
            f.disk.userFiles(),
            new Map([
                ["a.md", bytes("B")],
                ["b.md", bytes("A")]
            ])
        );
    });

    for (const timing of ["before the guarded write", "after a crash"]) {
        it(`keeps a note created ${timing} separate from the first download`, async (context) => {
            const uploaded: string[] = [];
            const f = await fixture(
                {},
                {
                    getDocumentVersionContent: async () => bytes("REMOTE"),
                    observePut: (id) => {
                        uploaded.push(id);
                    }
                },
                (state) => {
                    state.headEventId = 1;
                    state.stateTag = "1:h";
                    state.remoteDocs.peer = vaultDoc(
                        "peer",
                        "note.md",
                        1,
                        "REMOTE"
                    );
                }
            );
            context.after(async () => f.client.destroy());

            f.disk.boundary = async (label): Promise<void> => {
                if (label !== "read:snapshot:note.md") {
                    return;
                }

                f.disk.boundary = (): void => undefined;
                if (timing === "after a crash") {
                    throw new Error("interrupted");
                }

                await f.disk.userWrite("note.md", bytes("LOCAL"));
            };

            if (timing === "after a crash") {
                await assert.rejects(f.client.start(), /interrupted/u);
                await f.client.destroy();
                await f.disk.userWrite("note.md", bytes("LOCAL"));
                await f.recreateClient();
            }

            await f.client.start();

            const files = f.disk.userFiles();
            assert.deepEqual(files.get("note.md"), bytes("REMOTE"));
            assert.equal(files.size, 2);
            assert.deepEqual(
                new Set(files.values()),
                new Set([bytes("LOCAL"), bytes("REMOTE")])
            );
            assert.equal(uploaded.length, 1);
            assert.notEqual(uploaded[0], "peer");
        });
    }

    for (const operation of ["rename", "unlink"]) {
        for (const recovery of ["second interruption", "history reset"]) {
            it(`frees a former folder name after ${operation} and a ${recovery}`, async (context) => {
                const source = "box/nested/a.md";
                const documents = [vaultDoc("b", "box", 3, "B")];
                const uploads: string[] = [];
                let restored = false;

                if (operation === "rename") {
                    documents.push(vaultDoc("a", "else.md", 2, "A", 1));
                }

                const f = await fixture(
                    { [source]: { id: "a", text: "A" } },
                    {
                        getVaultSnapshot: async () => ({
                            documents,
                            headEventId: 3,
                            stateTag: restored ? "3:restored" : "3:h",
                            historyReset: restored
                        }),
                        getDocumentVersionContent: async ({ vaultUpdateId }) =>
                            bytes(vaultUpdateId === 1 ? "A" : "B"),
                        observePut: (id) => {
                            uploads.push(id);
                        }
                    },
                    (state) => {
                        state.headEventId = 1;
                        state.stateTag = "1:h";
                        setSyncBase(state, vaultDoc("a", source, 1, "A"));
                    }
                );
                context.after(async () => f.client.destroy());

                const stops = ["durable:rmdir:box/nested"];
                if (recovery === "second interruption") {
                    stops.unshift(`durable:${operation}:${source}`);
                }

                for (const stop of stops) {
                    f.disk.boundary = (label): void => {
                        if (label.startsWith(stop)) {
                            throw new Error("interrupted");
                        }
                    };

                    await assert.rejects(f.client.start(), /interrupted/u);
                    await f.client.destroy();
                    await f.recreateClient();
                }

                restored = recovery === "history reset";
                f.disk.boundary = (): void => undefined;
                await f.client.start();

                assert.deepEqual(uploads, []);
                assert.deepEqual(f.disk.userFiles().get("box"), bytes("B"));

                if (operation === "rename") {
                    assert.deepEqual(
                        f.disk.userFiles().get("else.md"),
                        bytes("A")
                    );
                }
            });
        }
    }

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
            { "a.md": { id: "a", text: v3 } },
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

    it("replans a concurrent editor change and recovers the exact merge after a failed final save", async (context) => {
        const original = "alpha\nmiddle\nomega\n";
        const remote = "alpha\nmiddle\nREMOTE\n";
        const merged = "LOCAL\nmiddle with live edit\nREMOTE\n";
        const path = "note.md";
        let published = false;
        const uploaded: string[] = [];

        const originalHash = await hash(bytes(original));

        const f = await fixture(
            { [path]: { id: "note", text: original } },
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

        f.client.syncLocallyUpdatedFiles([path]);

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
            { "a.md": { id: "a", text: "old" } },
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

        const statuses: SyncAttemptStatus[] = [];
        f.client.onSyncAttemptStatusChanged.add((status) => {
            statuses.push(status);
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

        assert.deepEqual(statuses, [
            SyncAttemptStatus.SYNCING,
            SyncAttemptStatus.IDLE
        ]);
        assert.deepEqual(uploads, ["new"]);
        assert.equal(
            f.persistence.snapshot().sync?.docs.a?.baseContent?.hash,
            await hash(bytes("new"))
        );
    });

    it("retries an edited path after its scan could not be saved", async (context) => {
        const f = await fixture({ "a.md": { id: "a", text: "v1" } });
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

        f.client.syncLocallyUpdatedFiles(["a.md"]);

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
        const f = await fixture({ "a.md": { id: "a", text: "v1" } });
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
                f.client.syncLocallyUpdatedFiles(["a.md"]);
            }
        };

        await f.disk.userWrite("a.md", bytes("v2"));
        f.client.syncLocallyUpdatedFiles(["a.md"]);
        await f.client.waitUntilFinished();

        assert.equal(
            f.persistence.snapshot().sync?.docs.a?.baseContent?.hash,
            await hash(bytes("v3"))
        );
    });

    it("retries the original request ID and checkpoint after unrelated commits", async (context) => {
        const docRequestIds: string[] = [];
        let failDoc = 2;

        const f = await fixture(
            { "a.md": { id: "a", text: "hello" } },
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
