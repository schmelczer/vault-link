import { testId } from "../values";
import {
    parseStateTag,
    parseVaultUpdateId,
    documentEntries
} from "../../src/domain";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    createClientFixture as fixture,
    bytes,
    setSyncBase,
    vaultDoc
} from "../test-helpers";
import { SyncService } from "../../src/services/sync-service";
import { SyncError } from "../../src/errors/errors";
import { SyncType } from "../../src/tracing/sync-history";
import type { VaultDocument } from "../../src/services/http-response";

describe("Applying remote changes", () => {
    for (const rule of ["ignored", "oversized"]) {
        for (const local of ["peer", "offline"]) {
            it(`compares a previously ${rule} file on first contact (${local})`, async (context) => {
                const uploads: string[] = [];
                const snapshot = {
                    headEventId: 1,
                    stateTag: "1:h",
                    documents: [vaultDoc("a", "note.md", 1, "peer")]
                };
                const f = await fixture(
                    {},
                    {
                        getVaultSnapshot: async (tag) =>
                            tag === null ? snapshot : undefined,
                        getDocumentVersionContent: async () => bytes("peer"),
                        observePut: (id) => {
                            uploads.push(id);
                        }
                    },
                    (state) => {
                        delete state.headEventId;
                        delete state.stateTag;
                    }
                );
                context.after(async () => f.client.destroy());

                await f.disk.userWrite("note.md", bytes(local));
                await f.client.setSettings(
                    rule === "ignored"
                        ? { ignorePatterns: ["note.md"] }
                        : { maxFileSizeMB: 0 }
                );
                await f.client.start();

                assert.equal(uploads.length, 0);

                await f.client.destroy();
                await f.recreateClient();
                await f.client.setSettings({
                    ignorePatterns: [],
                    maxFileSizeMB: 1
                });
                await f.client.start();

                const files = f.disk.userFiles();
                assert.deepEqual(files.get("note.md"), bytes("peer"));

                files.delete("note.md");
                assert.deepEqual(
                    [...files.values()],
                    local === "peer" ? [] : [bytes(local)]
                );
                assert.equal(uploads.length, files.size);
                assert.ok(!uploads.includes(testId("a")));
            });
        }
    }

    it("retries a failed download even when an unrelated upload is too large", async (context) => {
        context.mock.timers.enable({ apis: ["setTimeout"] });
        const { client, disk } = await fixture(
            { "large.bin": { id: "large", text: "too large" } },
            {
                getDocumentVersionContent: async () => bytes("peer"),
                observePut: (id) => {
                    assert.equal(id, testId("large"));
                    throw new SyncError("HTTP 413", {
                        kind: "storage",
                        action: "reduceFileSize",
                        retry: "nextSync",
                        status: 413,
                        path: "large.bin"
                    });
                }
            },
            (state) => {
                state.headEventId = parseVaultUpdateId(1);
                state.stateTag = parseStateTag("1:h");
                state.remoteDocs[testId("a")] = vaultDoc(
                    "a",
                    "note.md",
                    1,
                    "peer"
                );
            }
        );
        context.after(async () => client.destroy());
        await client.setSettings({ networkRetryIntervalMs: 100 });

        disk.boundary = (label): void => {
            if (label === "before:write:note.md") {
                throw new DOMException("Full", "QuotaExceededError");
            }
        };

        await assert.rejects(client.start(), /Insufficient storage/u);

        disk.boundary = (): void => undefined;
        context.mock.timers.tick(100);

        await assert.rejects(client.waitUntilFinished(), {
            failure: {
                kind: "storage",
                action: "reduceFileSize",
                retry: "nextSync",
                status: 413,
                path: "large.bin"
            }
        });

        assert.deepEqual(disk.userFiles().get("note.md"), bytes("peer"));
    });

    it("defers a chain of remote renames blocked by an ignored destination", async (context) => {
        const { client, disk } = await fixture(
            {
                "a.md": { id: "a", text: "A" },
                "b.md": { id: "b", text: "B" },
                "c.md": { id: "c", text: "C" }
            },
            {
                getDocumentVersionContent: async () => bytes("d"),
                observePut: () =>
                    assert.fail(
                        "A local ignore rule must not rename a server file"
                    )
            },
            (state) => {
                state.headEventId = parseVaultUpdateId(7);
                state.stateTag = parseStateTag("7:h");
                setSyncBase(state, vaultDoc("a", "a.md", 1, "A"));
                setSyncBase(state, vaultDoc("b", "b.md", 2, "B"));
                setSyncBase(state, vaultDoc("c", "c.md", 3, "C"));

                state.remoteDocs[testId("a")] = vaultDoc(
                    "a",
                    "hidden.md",
                    4,
                    "A",
                    1
                );
                state.remoteDocs[testId("b")] = vaultDoc(
                    "b",
                    "a.md",
                    5,
                    "B",
                    2
                );
                state.remoteDocs[testId("c")] = vaultDoc(
                    "c",
                    "b.md",
                    6,
                    "C",
                    3
                );
                state.remoteDocs[testId("d")] = vaultDoc(
                    "d",
                    "other.md",
                    7,
                    "d"
                );
            }
        );
        context.after(async () => client.destroy());
        await client.setSettings({ ignorePatterns: ["hidden.md"] });

        await client.start();

        assert.deepEqual(
            disk.userFiles(),
            new Map([
                ["a.md", bytes("A")],
                ["b.md", bytes("B")],
                ["c.md", bytes("C")],
                ["other.md", bytes("d")]
            ])
        );

        await client.setSettings({ ignorePatterns: [] });

        assert.deepEqual(
            disk.userFiles(),
            new Map([
                ["hidden.md", bytes("A")],
                ["a.md", bytes("B")],
                ["b.md", bytes("C")],
                ["other.md", bytes("d")]
            ])
        );
    });

    for (const operation of ["download", "rename"]) {
        it(`keeps the remote ${operation} at its path even when the conflict folder is ignored`, async (context) => {
            const rename = operation === "rename";
            const note = vaultDoc("a", "note.md", 3, "first", rename ? 1 : 3);
            const other = vaultDoc("b", "other.md", 2, "other");
            const downloads: number[] = [];

            const { client, disk, persistence } = await fixture(
                rename ? { "old.md": { id: "a", text: "first" } } : {},
                {
                    getVaultSnapshot: async () => ({
                        headEventId: 3,
                        stateTag: "3:h",
                        documents: [note, other]
                    }),
                    getDocumentVersionContent: async ({ vaultUpdateId }) => {
                        downloads.push(vaultUpdateId);
                        return bytes(vaultUpdateId === 2 ? "other" : "first");
                    },
                    observePut: () => assert.fail("Unexpected upload")
                },
                (state) => {
                    if (rename) {
                        state.headEventId = parseVaultUpdateId(1);
                        state.stateTag = parseStateTag("1:h");
                        setSyncBase(state, vaultDoc("a", "old.md", 1, "first"));
                    }
                }
            );
            context.after(async () => client.destroy());

            await disk.createDirectory("note.md/nested");
            await disk.createDirectory(
                `note.md (conflict ${testId("a")})/existing`
            );
            await client.setSettings({ ignorePatterns: ["**/*conflict*"] });

            await client.start();

            const files = disk.userFiles();
            assert.deepEqual(files.get("other.md"), bytes("other"));
            assert.deepEqual(files.get("note.md"), bytes("first"));
            assert.equal(files.size, 2);
            assert.ok(
                await disk.stat(`note.md (conflict ${testId("a")})/existing`)
            );
            assert.ok(
                await disk.stat(`note.md (conflict ${testId("a")}) (1)/nested`)
            );
            assert.equal(
                persistence.snapshot().sync?.docs[testId("a")]?.path,
                "note.md"
            );
            assert.deepEqual(
                downloads.sort((a, b) => a - b),
                rename ? [2] : [2, 3]
            );

            client.requestSync();
            await client.waitUntilFinished();

            assert.equal(
                await disk.stat(`note.md (conflict ${testId("a")}) (2)`),
                undefined
            );
            assert.deepEqual(
                downloads.sort((a, b) => a - b),
                rename ? [2] : [2, 3]
            );
        });
    }

    it("rescans a displaced folder and keeps ignored children private", async (context) => {
        const uploads: string[] = [];
        const { client, disk } = await fixture(
            {},
            {
                getVaultSnapshot: async (tag) =>
                    tag === '"0:empty"'
                        ? {
                              headEventId: 1,
                              stateTag: "1:h",
                              documents: [vaultDoc("a", "Notes", 1, "peer")]
                          }
                        : undefined,
                getDocumentVersionContent: async () => bytes("peer"),
                observePut: (_, request) => {
                    assert.ok(request.path !== null);
                    uploads.push(request.path);
                }
            }
        );
        context.after(async () => client.destroy());

        await disk.userWrite("Notes/private.txt", bytes("private"));
        await disk.userWrite("Notes/Sub/one.md", bytes("first"));
        await disk.userWrite("Notes/two.md", bytes("second"));
        await client.setSettings({ ignorePatterns: ["Notes/private.txt"] });
        disk.boundary = async (label): Promise<void> => {
            if (label.startsWith("before:renameDirectory:Notes->")) {
                await disk.userWrite("Notes/late.txt", bytes("late"));
            }
        };

        await client.start();

        const files = disk.userFiles();
        assert.deepEqual(files.get("Notes"), bytes("peer"));
        assert.deepEqual(
            files.get(`Notes (conflict ${testId("a")})/private.txt`),
            bytes("private")
        );
        assert.deepEqual(
            files.get(`Notes (conflict ${testId("a")})/late.txt`),
            bytes("late")
        );
        assert.deepEqual(
            files.get(`Notes (conflict ${testId("a")})/Sub/one.md`),
            bytes("first")
        );
        assert.deepEqual(
            files.get(`Notes (conflict ${testId("a")})/two.md`),
            bytes("second")
        );
        assert.deepEqual(uploads.sort(), [
            `Notes (conflict ${testId("a")})/Sub/one.md`,
            `Notes (conflict ${testId("a")})/late.txt`,
            `Notes (conflict ${testId("a")})/two.md`
        ]);
    });

    it("reserves planned downloads and retries a directory move after storage fills", async (context) => {
        const f = await fixture(
            {},
            {
                getDocumentVersionContent: async ({ documentId }) =>
                    bytes(documentId === testId("a") ? "a" : "b"),
                observePut: () => assert.fail("Unexpected upload")
            },
            (state) => {
                state.headEventId = parseVaultUpdateId(2);
                state.stateTag = parseStateTag("2:h");
                state.remoteDocs[testId("a")] = vaultDoc("a", "Notes", 1, "a");
                state.remoteDocs[testId("b")] = vaultDoc(
                    "b",
                    `Notes (conflict ${testId("a")})/peer`,
                    2,
                    "b"
                );
            }
        );
        context.after(async () => f.client.destroy());
        await f.disk.createDirectory("Notes/Empty");
        f.disk.boundary = (label): void => {
            if (
                label ===
                `before:renameDirectory:Notes->Notes (conflict ${testId("a")}) (1)`
            ) {
                throw Object.assign(new Error("Out of space"), {
                    code: "ENOSPC"
                });
            }
        };

        await assert.rejects(f.client.start(), /Insufficient storage/u);

        assert.ok(await f.disk.stat("Notes/Empty"));
        assert.deepEqual(
            f.disk.userFiles().get(`Notes (conflict ${testId("a")})/peer`),
            bytes("b")
        );

        f.disk.boundary = (): void => undefined;
        f.client.requestSync();
        await f.client.waitUntilFinished();

        assert.deepEqual(f.disk.userFiles().get("Notes"), bytes("a"));
        assert.ok(
            await f.disk.stat(`Notes (conflict ${testId("a")}) (1)/Empty`)
        );
    });

    it("resumes a download after an interruption immediately after moving the folder", async (context) => {
        const f = await fixture(
            {},
            {
                getVaultSnapshot: async () => ({
                    headEventId: 1,
                    stateTag: "1:h",
                    documents: [vaultDoc("a", "Notes", 1, "peer")]
                }),
                getDocumentVersionContent: async () => bytes("peer"),
                observePut: () => assert.fail("Unexpected upload")
            }
        );
        context.after(async () => f.client.destroy());
        await f.disk.createDirectory("Notes/Empty");
        f.disk.boundary = (label): void => {
            if (label.startsWith("durable:renameDirectory:")) {
                throw new Error("interrupted");
            }
        };

        await assert.rejects(f.client.start(), /interrupted/u);
        await f.client.destroy();
        await f.recreateClient();
        await f.client.start();

        assert.deepEqual(f.disk.userFiles().get("Notes"), bytes("peer"));
        assert.ok(await f.disk.stat(`Notes (conflict ${testId("a")})/Empty`));
        assert.equal(
            await f.disk.stat(`Notes (conflict ${testId("a")}) (1)`),
            undefined
        );
    });

    for (const stop of [
        "before:mkdir:folder",
        "before:rename:a.md",
        "durable:rename:a.md"
    ]) {
        it(`defers only dependent transfers when space runs out at ${stop}`, async (context) => {
            const uploads: string[] = [];
            const downloads: string[] = [];
            const f = await fixture(
                {
                    "a.md": { id: "a", text: "A" },
                    "b.md": { id: "b", text: "B" },
                    "local.md": "local"
                },
                {
                    getDocumentVersionContent: async ({ documentId }) => {
                        downloads.push(documentId);
                        return bytes(documentId === testId("c") ? "c" : "d");
                    },
                    observePut: (_, request) => {
                        assert.ok(request.path !== null);
                        uploads.push(request.path);
                    }
                },
                (state) => {
                    state.headEventId = parseVaultUpdateId(6);
                    state.stateTag = parseStateTag("6:h");
                    setSyncBase(state, vaultDoc("a", "a.md", 1, "A"));
                    setSyncBase(state, vaultDoc("b", "b.md", 2, "B"));

                    state.remoteDocs[testId("a")] = vaultDoc(
                        "a",
                        "folder/a.md",
                        3,
                        "A",
                        1
                    );
                    state.remoteDocs[testId("b")] = vaultDoc(
                        "b",
                        "a.md",
                        4,
                        "B",
                        2
                    );
                    state.remoteDocs[testId("c")] = vaultDoc(
                        "c",
                        "b.md",
                        5,
                        "c"
                    );
                    state.remoteDocs[testId("d")] = vaultDoc(
                        "d",
                        "d.md",
                        6,
                        "d"
                    );
                }
            );
            context.after(async () => f.client.destroy());

            f.disk.boundary = (label): void => {
                if (label.startsWith(stop)) {
                    throw stop.startsWith("before:mkdir")
                        ? Object.assign(new Error("Full"), { code: "ENOSPC" })
                        : new DOMException("Full", "QuotaExceededError");
                }
            };

            await assert.rejects(f.client.start(), /Insufficient storage/u);

            assert.deepEqual(uploads, ["local.md"]);
            assert.deepEqual(downloads, ["d"].map(testId));
            assert.deepEqual(f.disk.userFiles().get("b.md"), bytes("B"));
            assert.equal(
                f.persistence.snapshot().sync?.docs[testId("b")]?.basePath,
                "b.md"
            );

            await f.client.destroy();
            f.disk.boundary = (): void => undefined;
            await f.recreateClient();
            await f.client.start();

            assert.deepEqual(uploads, ["local.md"]);
            assert.deepEqual(downloads, ["d", "c"].map(testId));
            assert.equal(f.persistence.snapshot().sync?.inFlight, undefined);
            assert.deepEqual(f.disk.userFiles().get("folder/a.md"), bytes("A"));
            assert.deepEqual(f.disk.userFiles().get("a.md"), bytes("B"));
            assert.deepEqual(f.disk.userFiles().get("b.md"), bytes("c"));
        });
    }

    it("defers a chain of uploads waiting on a quota-blocked rename", async (context) => {
        const uploads: string[] = [];
        const { client, disk, persistence } = await fixture(
            {
                "moved.bin": { id: "a", text: "a" },
                "a.bin": { id: "b", text: "b" },
                "B.bin/note": { id: "c", text: "c" },
                "c.bin": { id: "new", text: "new" },
                "independent.md": { id: "other", text: "note" }
            },
            {
                getDocumentVersionContent: async () => bytes("peer edit"),
                observePut: (id) => {
                    uploads.push(id);
                    assert.ok(uploads.length <= 5, "repeated a blocked upload");
                }
            },
            (state) => {
                state.headEventId = parseVaultUpdateId(4);
                state.stateTag = parseStateTag("4:h");

                setSyncBase(state, vaultDoc("a", "a.bin", 1, "a"));
                setSyncBase(state, vaultDoc("b", "b.bin", 2, "b"));
                setSyncBase(state, vaultDoc("c", "c.bin", 3, "c"));
                state.remoteDocs[testId("a")] = vaultDoc(
                    "a",
                    "a.bin",
                    4,
                    "peer edit"
                );
            }
        );
        context.after(async () => client.destroy());

        disk.boundary = (label): void => {
            if (label === "before:write:moved.bin") {
                throw new DOMException("Full", "QuotaExceededError");
            }
        };

        await assert.rejects(client.start(), /Insufficient storage/u);

        assert.deepEqual(uploads, ["other"].map(testId));
        assert.equal(persistence.snapshot().sync?.inFlight, undefined);

        disk.boundary = (): void => undefined;
        client.requestSync();
        await client.waitUntilFinished();

        assert.deepEqual(uploads, ["other", "a", "b", "c", "new"].map(testId));
        assert.deepEqual(disk.userFiles().get("moved.bin"), bytes("peer edit"));
        assert.equal(
            persistence.snapshot().sync?.remoteDocs[testId("c")]?.path,
            "B.bin/note"
        );
    });

    for (const failure of ["download", "write"]) {
        it(`keeps a concurrent local note separate when storage fills during ${failure}`, async (context) => {
            let first = true;
            const f = await fixture(
                {},
                {
                    getDocumentVersionContent: async () => {
                        if (first) {
                            first = false;
                            await f.disk.userWrite("note.md", bytes("local"));

                            if (failure === "download") {
                                throw new DOMException(
                                    "Full",
                                    "QuotaExceededError"
                                );
                            }
                        }

                        return bytes("peer");
                    }
                },
                (state) => {
                    state.headEventId = parseVaultUpdateId(1);
                    state.stateTag = parseStateTag("1:h");
                    state.remoteDocs[testId("a")] = vaultDoc(
                        "a",
                        "note.md",
                        1,
                        "peer"
                    );
                }
            );
            context.after(async () => f.client.destroy());

            f.disk.boundary = (label): void => {
                if (label === "before:write:note.md") {
                    throw new DOMException("Full", "QuotaExceededError");
                }
            };

            await assert.rejects(f.client.start(), /Insufficient storage/u);

            assert.deepEqual(f.client.lastFailure, {
                kind: "storage",
                action: "freeSpace",
                retry: "automatic",
                path: "note.md",
                deferred: 1
            });

            await f.client.destroy();

            f.disk.boundary = (): void => undefined;
            await f.recreateClient();
            await f.client.start();

            const files = f.disk.userFiles();
            const conflict = [...files.keys()].find((path) =>
                path.startsWith("note (conflict ")
            );
            assert.ok(conflict !== undefined);
            assert.equal(files.size, 2);
            assert.deepEqual(files.get("note.md"), bytes("peer"));
            assert.deepEqual(files.get(conflict), bytes("local"));
            assert.equal(
                f.persistence.snapshot().sync?.remoteDocs[testId("a")]?.path,
                "note.md"
            );
        });
    }

    for (const local of ["different", "identical"]) {
        it(`handles ${local} text created while the first download waits for space`, async (context) => {
            const { client, disk } = await fixture(
                {},
                { getDocumentVersionContent: async () => bytes("peer") },
                (state) => {
                    state.headEventId = parseVaultUpdateId(1);
                    state.stateTag = parseStateTag("1:h");
                    state.remoteDocs[testId("a")] = vaultDoc(
                        "a",
                        "note.md",
                        1,
                        "peer"
                    );
                }
            );
            context.after(async () => client.destroy());

            disk.boundary = (label): void => {
                if (label === "before:write:note.md") {
                    throw new DOMException("Full", "QuotaExceededError");
                }
            };

            await assert.rejects(client.start(), /Insufficient storage/u);

            disk.boundary = (): void => undefined;
            await disk.userWrite(
                "note.md",
                bytes(local === "identical" ? "peer" : "local")
            );

            client.requestSync();
            await client.waitUntilFinished();

            const files = disk.userFiles();
            assert.deepEqual(files.get("note.md"), bytes("peer"));
            assert.deepEqual(
                [...files.values()]
                    .map((data) => new TextDecoder().decode(data))
                    .sort(),
                local === "identical" ? ["peer"] : ["local", "peer"]
            );
        });
    }

    it("counts a quota-blocked creation only after it succeeds on retry", async (context) => {
        const { client, disk } = await fixture(
            {},
            {
                getVaultSnapshot: async (tag) =>
                    tag === '"1:h"'
                        ? undefined
                        : {
                              stateTag: "1:h",
                              headEventId: 1,
                              documents: [vaultDoc("a", "large.md", 1, "large")]
                          },
                getDocumentVersionContent: async () => bytes("large")
            }
        );
        context.after(async () => client.destroy());

        disk.boundary = (label): void => {
            if (label === "before:write:large.md") {
                throw new DOMException("Full", "QuotaExceededError");
            }
        };

        await assert.rejects(client.start(), /Insufficient storage/u);

        assert.equal(disk.userFiles().has("large.md"), false);
        assert.equal(client.history.stats.success, 0);

        disk.boundary = (): void => undefined;
        client.requestSync();
        await client.waitUntilFinished();

        assert.deepEqual(disk.userFiles().get("large.md"), bytes("large"));
        assert.equal(client.history.stats.success, 1);
        assert.deepEqual(
            client.history.entries.map((entry) => entry.details),
            [{ type: SyncType.CREATE, relativePath: "large.md" }]
        );
    });

    it("records a combined remote edit and rename once and skips untouched files", async (context) => {
        const docs = [
            vaultDoc("a", "a.md", 1, "original"),
            vaultDoc("b", "b.md", 2, "gone"),
            vaultDoc("c", "c.md", 3, "untouched")
        ];
        let head = 3;
        const { client } = await fixture(
            {},
            {
                getVaultSnapshot: async () => ({
                    headEventId: head,
                    stateTag: String(head) + ":h",
                    documents: docs
                }),
                getDocumentVersionContent: async ({ vaultUpdateId }) =>
                    bytes(
                        ["", "original", "gone", "untouched", "edited"][
                            vaultUpdateId
                        ] ?? ""
                    )
            }
        );
        context.after(async () => client.destroy());

        await client.start();

        assert.equal(client.history.stats.success, 3);

        docs.splice(0, 2, vaultDoc("a", "renamed.md", 4, "edited"));
        head = 5;

        client.requestSync();
        await client.waitUntilFinished();

        assert.equal(client.history.stats.success, 5);
        assert.deepEqual(
            client.history.entries.slice(0, 2).map((entry) => entry.details),
            [
                { type: SyncType.DELETE, relativePath: "b.md" },
                {
                    type: SyncType.MOVE,
                    movedFrom: "a.md",
                    relativePath: "renamed.md"
                }
            ]
        );
    });

    it("fetches only edited peer documents, defers oversized heads, and skips download on remote rename-only", async (context) => {
        const files: Record<string, { id: string; text: string }> = {};
        const serverDocs = new Map<string, VaultDocument>();

        for (let i = 0; i < 50; i++) {
            const id = `note-${i}`;
            const path = `${id}.md`;
            files[path] = { id, text: "original" };
            serverDocs.set(testId(id), vaultDoc(id, path, 1, "original"));
        }

        // note-9 has an oversized remote version 2.
        serverDocs.set(testId("note-9"), {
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
                initial.headEventId = parseVaultUpdateId(2);
                initial.stateTag = parseStateTag("2:h");

                for (const [id, doc] of documentEntries(initial.docs)) {
                    assert.ok(doc.observedHash !== undefined);

                    doc.basePath = doc.path;
                    doc.baseVersion = parseVaultUpdateId(1);
                    doc.baseContent = {
                        version: parseVaultUpdateId(1),
                        hash: doc.observedHash
                    };

                    const srv = serverDocs.get(id);
                    assert.ok(srv);

                    initial.remoteDocs[id] = {
                        path: srv.path,
                        version: srv.version,
                        contentVersion: srv.contentVersion,
                        userId: srv.userId,
                        contentHash: srv.contentHash,
                        contentSize: srv.contentSize
                    };
                }
            }
        );
        context.after(async () => f.client.destroy());
        await f.client.setSettings({ maxFileSizeMB: 10 });

        await f.client.start();

        assert.deepEqual(fetched, []);

        // Peer edits note-7 -> only version 3 is fetched.
        headEventId = 3;
        serverDocs.set(
            testId("note-7"),
            vaultDoc("note-7", "note-7.md", 3, "updated")
        );
        f.client.requestSync();

        await f.client.waitUntilFinished();

        assert.deepEqual(fetched, [3]);
        assert.deepEqual(f.disk.userFiles().get("note-7.md"), bytes("updated"));
        assert.equal(f.persistence.snapshot().sync?.headEventId, 3);

        // Peer renames note-5 without editing content -> ZERO content downloads!
        headEventId = 4;
        serverDocs.set(
            testId("note-5"),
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
            f.persistence.snapshot().sync?.docs[testId("note-5")]?.baseVersion,
            4
        );

        // Peer shrinks note-9 to a small version 5 -> now fetched.
        headEventId = 5;
        serverDocs.set(
            testId("note-9"),
            vaultDoc("note-9", "note-9.md", 5, "updated")
        );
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

        assert.deepEqual(f.client.lastFailure, {
            kind: "conflict",
            action: "rescan",
            retry: "automatic",
            status: 409
        });
        assert.equal(f.disk.userFiles().size, 0);

        f.client.requestSync();
        await f.client.waitUntilFinished();

        assert.equal(f.client.lastFailure, undefined);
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

                    if (documentId === testId("a")) {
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
        assert.deepEqual(downloads, ["a", "b"].map(testId));
        assert.equal(
            f.persistence.snapshot().sync?.docs[testId("a")]?.path,
            "a.md"
        );

        failSecondDownload = false;
        f.client.requestSync();

        await f.client.waitUntilFinished();

        assert.equal(config.mock.callCount(), 2);
        assert.deepEqual(downloads, ["a", "b", "b"].map(testId));
        assert.deepEqual(f.disk.userFiles().get("b.md"), bytes("beta"));
        assert.deepEqual(
            Object.keys(f.persistence.snapshot().sync?.docs ?? {}).sort(),
            ["a", "b"].map(testId)
        );
    });
});
