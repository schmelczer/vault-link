import { testId } from "../values";
import {
    parseStateTag,
    parseVaultUpdateId,
    parseRelativePath
} from "../../src/domain";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    createClientFixture as fixture,
    bytes,
    setSyncBase,
    vaultDoc
} from "../test-helpers";
import { hash } from "../../src/utils/content-utils";

describe("Server history resets", () => {
    for (const edited of [false, true]) {
        it(`keeps notes separate when a restore swaps their names (edited: ${edited})`, async (context) => {
            const uploads: string[] = [];
            const { client, disk } = await fixture(
                {
                    "a.md": { id: "a", text: "AAAA" },
                    "b.md": { id: "b", text: "BBBB" }
                },
                {
                    getVaultSnapshot: async () => ({
                        headEventId: 2,
                        stateTag: "2:restored",
                        historyReset: true,
                        documents: [
                            vaultDoc("a", "b.md", 1, "AAAA"),
                            vaultDoc("b", "a.md", 2, "BBBB")
                        ]
                    }),
                    getDocumentVersionContent: async ({ documentId }) =>
                        bytes(documentId === testId("a") ? "AAAA" : "BBBB"),
                    observePut: (id) => {
                        uploads.push(id);
                    }
                },
                (state) => {
                    state.headEventId = parseVaultUpdateId(5);
                    state.stateTag = parseStateTag("5:old");
                    setSyncBase(state, vaultDoc("a", "a.md", 4, "AAAA", 1));
                    setSyncBase(state, vaultDoc("b", "b.md", 5, "BBBB", 2));
                }
            );
            context.after(async () => client.destroy());

            if (edited) {
                await disk.userWrite("a.md", bytes("AAAAedit"));
            }

            await client.start();

            assert.deepEqual(disk.userFiles().get("a.md"), bytes("BBBB"));
            assert.deepEqual(
                disk.userFiles().get("b.md"),
                bytes(edited ? "AAAAedit" : "AAAA")
            );
            assert.deepEqual(uploads, edited ? [testId("a")] : []);
        });
    }

    it("preserves an offline rename when the restored name is unchanged", async (context) => {
        const uploads: (string | null)[] = [];
        const note = vaultDoc("a", "old.md", 1, "text");
        const { client, disk } = await fixture(
            { "old.md": { id: "a", text: "text" } },
            {
                getVaultSnapshot: async () => ({
                    headEventId: 1,
                    stateTag: "1:restored",
                    historyReset: true,
                    documents: [note]
                }),
                getDocumentVersionContent: async () => bytes("text"),
                observePut: (id, request) => {
                    assert.equal(id, testId("a"));
                    uploads.push(request.path);
                }
            },
            (state) => {
                state.headEventId = parseVaultUpdateId(2);
                state.stateTag = parseStateTag("2:old");
                setSyncBase(state, note);
            }
        );
        context.after(async () => client.destroy());
        await disk.userRename("old.md", "new.md");

        await client.start();

        assert.deepEqual(uploads, ["new.md"]);
        assert.deepEqual(disk.userFiles().get("new.md"), bytes("text"));
    });

    for (const restored of ["old", "restored"]) {
        it(`keeps an ignored note's identity across a restore and restart (${restored})`, async (context) => {
            const f = await fixture(
                { "note.md": { id: "a", text: "old" } },
                {
                    getVaultSnapshot: async (tag) =>
                        tag === '"1:restored"'
                            ? undefined
                            : {
                                  headEventId: 1,
                                  stateTag: "1:restored",
                                  historyReset: true,
                                  documents: [
                                      vaultDoc("a", "note.md", 1, restored)
                                  ]
                              },
                    getDocumentVersionContent: async () => bytes(restored),
                    observePut: () =>
                        assert.fail("Unexpected upload of an ignored note")
                },
                (state) => {
                    state.headEventId = parseVaultUpdateId(1);
                    state.stateTag = parseStateTag("1:old");
                    setSyncBase(state, vaultDoc("a", "note.md", 1, "old"));
                }
            );
            context.after(async () => f.client.destroy());
            await f.client.setSettings({ ignorePatterns: ["note.md"] });

            await f.client.start();
            await f.client.destroy();

            assert.deepEqual(f.disk.userFiles().get("note.md"), bytes("old"));

            await f.recreateClient();
            await f.client.setSettings({ ignorePatterns: [] });
            await f.client.start();

            assert.deepEqual(
                f.disk.userFiles(),
                new Map([["note.md", bytes(restored)]])
            );
            assert.equal(
                f.persistence.snapshot().sync?.docs[testId("a")]?.baseVersion,
                1
            );
        });
    }

    for (const edited of [false, true]) {
        it(`handles deletion after a restore while the file was ignored (edited: ${edited})`, async (context) => {
            const uploads: string[] = [];
            const note = vaultDoc("a", "note.md", 1, "old");
            const { client, disk } = await fixture(
                { "note.md": { id: "a", text: "old" } },
                {
                    getVaultSnapshot: async (tag) =>
                        tag === '"1:old"'
                            ? {
                                  headEventId: 1,
                                  stateTag: "1:restored",
                                  historyReset: true,
                                  documents: [note]
                              }
                            : {
                                  headEventId: 2,
                                  stateTag: "2:deleted",
                                  documents: []
                              },
                    observePut: (id) => {
                        uploads.push(id);
                    }
                },
                (state) => {
                    state.headEventId = parseVaultUpdateId(1);
                    state.stateTag = parseStateTag("1:old");
                    setSyncBase(state, note);
                }
            );
            context.after(async () => client.destroy());
            await client.setSettings({ ignorePatterns: ["note.md"] });
            await client.start();

            if (edited) {
                await disk.userWrite("note.md", bytes("offline"));
            }

            await client.setSettings({ ignorePatterns: [] });

            assert.deepEqual(
                disk.userFiles().get("note.md"),
                edited ? bytes("offline") : undefined
            );
            assert.equal(uploads.length, edited ? 1 : 0);
            assert.ok(!uploads.includes(testId("a")));
        });
    }

    for (const scenario of [
        "clean",
        "ignored",
        "merged",
        "edited after the crash"
    ]) {
        it(`recovers an interrupted update across a restore (${scenario})`, async (context) => {
            const original = "first\nmiddle\nlast";
            const discarded = "first\nmiddle\nDISCARDED";
            const uploads: string[] = [];
            let snapshot = {
                headEventId: 2,
                stateTag: "2:discarded",
                historyReset: false,
                documents: [vaultDoc("a", "note.md", 2, discarded)]
            };

            const f = await fixture(
                { "note.md": { id: "a", text: original } },
                {
                    getVaultSnapshot: async (tag) =>
                        tag === '"' + snapshot.stateTag + '"'
                            ? undefined
                            : snapshot,
                    getDocumentVersionContent: async ({ vaultUpdateId }) => {
                        if (snapshot.historyReset) {
                            return bytes("RESTORED");
                        }

                        return bytes(
                            vaultUpdateId === 1 ? original : discarded
                        );
                    },
                    observePut: (id) => {
                        uploads.push(id);
                    }
                },
                (state) => {
                    state.headEventId = parseVaultUpdateId(1);
                    state.stateTag = parseStateTag("1:original");
                    setSyncBase(state, vaultDoc("a", "note.md", 1, original));
                }
            );
            context.after(async () => f.client.destroy());

            if (scenario === "merged") {
                await f.disk.userWrite("note.md", bytes("LOCAL\nmiddle\nlast"));
            }

            f.disk.boundary = (label): void => {
                if (label === "durable:write:note.md") {
                    throw new Error("interrupted");
                }
            };

            await assert.rejects(f.client.start(), /interrupted/u);
            await f.client.destroy();

            if (scenario === "edited after the crash") {
                await f.disk.userWrite("note.md", bytes("LOCAL"));
            }

            snapshot = {
                headEventId: 1,
                stateTag: "1:restored",
                historyReset: true,
                documents: [vaultDoc("a", "note.md", 1, "RESTORED")]
            };
            f.disk.boundary = (): void => undefined;

            await f.recreateClient();

            if (scenario === "ignored") {
                await f.client.setSettings({ ignorePatterns: ["note.md"] });
            }

            await f.client.start();

            if (scenario === "ignored") {
                await f.client.setSettings({ ignorePatterns: [] });
            }

            const text = new TextDecoder().decode(
                f.disk.userFiles().get("note.md")
            );

            if (scenario === "clean" || scenario === "ignored") {
                assert.equal(text, "RESTORED");
                assert.deepEqual(uploads, []);
            } else {
                assert.match(text, /LOCAL/u);
                assert.match(text, /RESTORED/u);
                assert.deepEqual(uploads, ["a"].map(testId));
            }
        });
    }

    for (const scenario of [
        "published",
        "unrelated",
        "ignored",
        "different ID"
    ]) {
        it(`verifies an interrupted first write across a restore (${scenario})`, async (context) => {
            const published = scenario === "published";
            const id = scenario === "different ID" ? "new" : "peer";
            const digest = await hash(bytes("discarded"));
            const uploads: string[] = [];
            const { client, disk } = await fixture(
                {
                    "note.md": {
                        id: "peer",
                        text: published ? "discarded" : "local"
                    }
                },
                {
                    getVaultSnapshot: async (tag) =>
                        tag === '"1:restored"'
                            ? undefined
                            : {
                                  headEventId: 1,
                                  stateTag: "1:restored",
                                  historyReset: true,
                                  documents: [
                                      vaultDoc(id, "note.md", 1, "restored")
                                  ]
                              },
                    getDocumentVersionContent: async () => bytes("restored"),
                    observePut: (documentId) => {
                        uploads.push(documentId);
                    }
                },
                (state) => {
                    state.pendingStateTag = parseStateTag("2:discarded");
                    state.docs[testId("peer")] = {
                        path: parseRelativePath("note.md")
                    };
                    state.inFlight = {
                        [testId("peer")]: {
                            kind: "write",
                            path: parseRelativePath("note.md"),
                            resultHash: digest,
                            basePath: parseRelativePath("note.md"),
                            baseVersion: parseVaultUpdateId(2),
                            base: {
                                version: parseVaultUpdateId(2),
                                hash: digest
                            }
                        }
                    };
                }
            );
            context.after(async () => client.destroy());

            if (scenario === "ignored") {
                await client.setSettings({ ignorePatterns: ["note.md"] });
            }

            await client.start();

            if (scenario === "ignored") {
                await client.setSettings({ ignorePatterns: [] });
            }

            const files = disk.userFiles();
            assert.deepEqual(files.get("note.md"), bytes("restored"));
            assert.equal(files.size, published ? 1 : 2);
            assert.equal(uploads.length, published ? 0 : 1);
            assert.ok(!uploads.includes(testId(id)));

            if (!published) {
                files.delete("note.md");
                assert.deepEqual([...files.values()], [bytes("local")]);
            }
        });
    }

    it("requests a full snapshot when only the cached state tag is present", async (context) => {
        const f = await fixture(
            {},
            {
                getVaultSnapshot: async (etag) => {
                    assert.equal(etag, null);
                    return { headEventId: 0, stateTag: "0:new", documents: [] };
                }
            },
            (state) => {
                delete state.headEventId;
            }
        );
        context.after(async () => f.client.destroy());

        await f.client.start();

        const state = f.persistence.snapshot().sync;
        assert.equal(state?.headEventId, 0);
        assert.equal(state.stateTag, "0:new");
    });

    it("never pairs a new state tag with the previous snapshot's event ID", async (context) => {
        const f = await fixture(
            {},
            {
                getVaultSnapshot: async () =>
                    Response.json({
                        stateTag: "1:incomplete",
                        documents: []
                    })
            }
        );
        context.after(async () => f.client.destroy());
        const before = f.persistence.snapshot();

        await assert.rejects(f.client.start(), /Invalid vault snapshot/u);

        assert.deepEqual(f.persistence.snapshot(), before);
    });

    it("rejects a 304 during recovery before changing the saved checkpoint", async (context) => {
        const f = await fixture(
            {},
            { getVaultSnapshot: async () => undefined },
            (state) => {
                state.pendingStateTag = parseStateTag("1:pending");
            }
        );
        context.after(async () => f.client.destroy());

        await assert.rejects(f.client.start(), /HTTP 304/u);

        assert.equal(
            f.persistence.snapshot().sync?.pendingStateTag,
            "1:pending"
        );
    });

    it("resets sync metadata and re-bootstraps when server snapshot headEventId regresses (backup restore)", async (context) => {
        let snapshotCalls = 0;

        const f = await fixture(
            { "a.md": { id: "a", text: "hello" } },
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
                initial.headEventId = parseVaultUpdateId(10);
                initial.stateTag = parseStateTag("10:old");

                const local = initial.docs[testId("a")];
                assert.ok(local?.observedHash !== undefined);
                initial.remoteDocs[testId("a")] = {
                    path: parseRelativePath("a.md"),
                    version: parseVaultUpdateId(10),
                    contentVersion: parseVaultUpdateId(10),
                    userId: "u",
                    contentHash: local.observedHash,
                    contentSize: 5
                };

                local.basePath = parseRelativePath("a.md");
                local.baseVersion = parseVaultUpdateId(10);

                local.baseContent = {
                    version: parseVaultUpdateId(10),
                    hash: local.observedHash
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
                { "a.bin": { id: "a", text: "discarded" } },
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
                    state.headEventId =
                        saved === "complete snapshot"
                            ? parseVaultUpdateId(2)
                            : parseVaultUpdateId(1);
                    state.stateTag =
                        saved === "complete snapshot"
                            ? parseStateTag("2:discarded")
                            : parseStateTag("1:common");

                    if (saved === "pending acknowledgement") {
                        state.pendingStateTag = parseStateTag("2:discarded");
                    }

                    const doc = state.docs[testId("a")];

                    assert.ok(
                        doc?.observedHash !== undefined &&
                            doc.observedHash.length > 0
                    );
                    state.remoteDocs[testId("a")] = {
                        path: parseRelativePath("a.bin"),
                        version: parseVaultUpdateId(2),
                        contentVersion: parseVaultUpdateId(2),
                        contentHash: doc.observedHash,
                        contentSize: 9,
                        userId: "test"
                    };

                    doc.baseVersion = parseVaultUpdateId(2);
                    doc.baseContent = {
                        version: parseVaultUpdateId(2),
                        hash: doc.observedHash
                    };
                    doc.basePath = parseRelativePath("a.bin");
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
});
