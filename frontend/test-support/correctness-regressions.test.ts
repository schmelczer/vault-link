import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, bytes, head } from "./sync-fixture";
import { toHashedSnapshot } from "../sync-client/src/snapshot";
import {
    LocalChangesDuringReconciliation,
    ServerHistoryChangedError
} from "../sync-client/src/errors/errors";
import {
    applyFilePlan,
    type PlannedContentWrite
} from "../sync-client/src/file-operations/file-apply";
import { localFileManifestEntries } from "../sync-client/src/sync-operations/manifest";
import { LocalScanner } from "../sync-client/src/sync-operations/local-scan";
import type { EventBatch } from "../sync-client/src/services/types/EventBatch";
import type { VaultSnapshot } from "../sync-client/src/services/types/VaultSnapshot";
import type { SyncState } from "../sync-client/src/persistence/store";
import { SyncEventType } from "../sync-client/src/services/protocol-types";
import type { MemoryDisk } from "./storage";

type Fixture = Awaited<ReturnType<typeof fixture>>;

function runApply(
    f: Fixture,
    target: SyncState,
    writes: Readonly<Partial<Record<string, PlannedContentWrite>>> = {},
    assertRevision: () => void = () => {}
) {
    return applyFilePlan(
        {
            fs: f.disk.session(),
            store: f.store,
            serverConfig: f.serverConfig,
            isProtectedFile: (path, size) =>
                f.settings.isIgnored(path) || f.settings.isOversized(size)
        },
        { target, writes, assertRevision }
    );
}

async function rescan(f: Fixture) {
    const scanner = new LocalScanner(f.disk.session(), f.settings);
    const result = await scanner.scanFull(f.store.state);
    await f.store.commitSync(result.state, result.consumedEventIds);
}

async function runOneSync(f: Fixture) {
    f.loop.start();
    try {
        await f.loop.waitUntilFinished();
    } finally {
        await f.loop.stop();
    }
}

for (const operation of [
    "delete",
    "write",
    "atomicUpdateText",
    "rename"
] as const) {
    test(`a notified move/recreate before ${operation} prevents the filesystem call`, async (t) => {
        const source = operation === "atomicUpdateText" ? "b.md" : "b.bin";
        const f = await fixture({ "a.bin": "A", [source]: "B" });
        const next = f.store.cloneSync();
        next.cursor = 2;
        next.docs.a.path = "remote-a.bin";
        if (operation === "delete") {
            delete next.docs.b.path;
            delete next.docs.b.observedHash;
        }
        if (operation === "rename") next.docs.b.path = "remote-b.bin";
        const writes: Partial<Record<string, PlannedContentWrite>> =
            operation === "write" || operation === "atomicUpdateText"
                ? {
                      b: {
                          expected: await toHashedSnapshot(
                              (await f.disk.read(source))!
                          ),
                          replacement: await toHashedSnapshot({
                              content: bytes("REMOTE B")
                          })
                      }
                  }
                : {};
        const boundary = {
            delete: "read:stat:b.bin",
            write: "read:snapshot:b.bin",
            atomicUpdateText: "read:snapshot:b.md",
            rename: "read:stat:remote-b.bin"
        }[operation];
        const fs = f.disk.session() as MemoryDisk;
        const method = operation === "delete" ? "deleteFile" : operation;
        const mutation = t.mock.method(fs, method);
        const otherMutations = t.mock.method(
            fs,
            operation === "atomicUpdateText" ? "write" : "atomicUpdateText"
        );
        let revision = 0;
        const expectedRevision = revision;
        let changed = false;
        f.disk.boundary = async (label) => {
            if (changed || label !== boundary) return;
            changed = true;
            revision++;
            await f.disk.userRename(source, "user-b.bin");
            await f.loop.syncLocallyUpdatedFile({
                oldPath: source,
                relativePath: "user-b.bin"
            });
            await f.disk.userWrite(source, bytes("UNRELATED NEW DOCUMENT"));
            await f.loop.syncLocallyCreatedFile(source);
        };
        await assert.rejects(
            applyFilePlan(
                {
                    fs,
                    store: f.store,
                    serverConfig: f.serverConfig,
                    isProtectedFile: () => false
                },
                {
                    target: next,
                    writes,
                    assertRevision: () => {
                        if (revision !== expectedRevision)
                            throw new LocalChangesDuringReconciliation();
                    }
                }
            ),
            LocalChangesDuringReconciliation
        );
        assert(changed);
        assert.equal(
            mutation.mock.calls.filter((call) => call.arguments[0] === source)
                .length,
            0
        );
        assert.equal(otherMutations.mock.callCount(), 0);
        assert.deepEqual(
            f.disk.userFiles().get(source),
            bytes("UNRELATED NEW DOCUMENT")
        );
        assert.deepEqual(f.disk.userFiles().get("user-b.bin"), bytes("B"));
        f.disk.boundary = () => {};
        await rescan(f);
        assert.equal(f.store.state.docs.b?.path, "user-b.bin");
        assert.notEqual(f.store.findDocumentId(source), "b");
        assert.equal(f.store.state.cursor, 0);
    });
}

for (const operation of ["conflict rename", "directory pruning"] as const) {
    test(`a notified create before ${operation} prevents the filesystem call`, async (t) => {
        const f = await fixture({ "a.md": "A", "b.md": "B" });
        const next = f.store.cloneSync();
        if (operation === "conflict rename") {
            next.docs.a.path = "b.md";
            next.docs.b.path = "a.md";
        } else {
            await f.disk.createDirectory("folder/nested");
            next.docs.a.path = "folder";
        }
        const fs = f.disk.session();
        const rename = t.mock.method(fs, "rename");
        const removeEmpty = t.mock.method(fs, "removeEmptyDirectory");
        let revision = 0;
        const expectedRevision = revision;
        let changed = false;
        f.disk.boundary = async (label) => {
            if (
                changed ||
                label !==
                    (operation === "conflict rename"
                        ? "read:list:"
                        : "read:list:folder")
            )
                return;
            changed = true;
            revision++;
            await f.disk.userWrite("local.md", bytes("NEW LOCAL DOCUMENT"));
            await f.loop.syncLocallyCreatedFile("local.md");
        };
        await assert.rejects(
            applyFilePlan(
                {
                    fs,
                    store: f.store,
                    serverConfig: f.serverConfig,
                    isProtectedFile: () => false
                },
                {
                    target: next,
                    writes: {},
                    assertRevision: () => {
                        if (revision !== expectedRevision)
                            throw new LocalChangesDuringReconciliation();
                    }
                }
            ),
            LocalChangesDuringReconciliation
        );
        assert(changed);
        assert.equal(rename.mock.callCount(), 0);
        assert.equal(removeEmpty.mock.callCount(), 0);
        assert.deepEqual(
            f.disk.userFiles(),
            new Map([
                ["a.md", bytes("A")],
                ["b.md", bytes("B")],
                ["local.md", bytes("NEW LOCAL DOCUMENT")]
            ])
        );
        if (operation === "directory pruning")
            assert.notEqual(await f.disk.stat("folder/nested"), undefined);
    });
}

test("a notified create during download destination preparation keeps the new local document", async () => {
    const batch: EventBatch = {
        headEventId: 2,
        endEventId: 2,
        events: [
            {
                eventId: 1,
                requestId: "content",
                type: SyncEventType.Content,
                document: head("remote", 1, "REMOTE")
            },
            {
                eventId: 2,
                requestId: "manifest",
                type: SyncEventType.FileManifest,
                fileManifest: {
                    fileManifestId: 2,
                    parentFileManifestId: 1,
                    userId: "user",
                    deviceId: "device",
                    changes: { remote: "new.md" }
                }
            }
        ]
    };
    const f = await fixture(
        {},
        {
            getEvents: async (after) =>
                after === 0
                    ? batch
                    : { headEventId: 2, endEventId: 2, events: [] },
            getDocumentVersionContent: async () => bytes("REMOTE"),
            putFileContent: async (id) => ({
                type: "Accepted",
                ...head(id, 3, "NEW LOCAL DOCUMENT")
            }),
            pushFileManifest: async () => ({
                type: "Accepted",
                fileManifestId: 4
            })
        }
    );
    let changed = false;
    f.disk.boundary = async (label) => {
        if (changed || label !== "read:stat:new.md") return;
        changed = true;
        await f.disk.userWrite("new.md", bytes("NEW LOCAL DOCUMENT"));
        await f.loop.syncLocallyCreatedFile("new.md");
    };
    await runOneSync(f);
    assert(changed);
    const entries = localFileManifestEntries(f.store.state);
    const local = Object.entries(entries).find(([id]) => id !== "remote");
    assert(local);
    assert.deepEqual(
        f.disk.userFiles().get(local[1]),
        bytes("NEW LOCAL DOCUMENT")
    );
    assert.deepEqual(f.disk.userFiles().get(entries.remote), bytes("REMOTE"));
});

test("an incoming ignored document stays ignored through conflict allocation and upload planning", async () => {
    let downloads = 0;
    let uploads = 0;
    let manifestSent = false;
    const f = await fixture(
        {},
        {
            getEvents: async (after) =>
                after === 1 && !manifestSent
                    ? {
                          headEventId: 2,
                          endEventId: 2,
                          events: [
                              {
                                  eventId: 2,
                                  requestId: "r1",
                                  type: SyncEventType.FileManifest,
                                  fileManifest: {
                                      fileManifestId: 2,
                                      parentFileManifestId: 1,
                                      userId: "user",
                                      deviceId: "device",
                                      changes: { remote: "private.md" }
                                  }
                              }
                          ]
                      }
                    : { headEventId: after, endEventId: after, events: [] },
            getDocumentMetadata: async (id) => head(id, 1, "REMOTE IGNORED"),
            getDocumentVersionContent: async () => {
                downloads++;
                return bytes("REMOTE IGNORED");
            },
            putFileContent: async (id) => {
                uploads++;
                return {
                    type: "Accepted",
                    ...head(id, uploads + 2, "PRIVATE LOCAL")
                };
            },
            pushFileManifest: async () => {
                uploads++;
                return { type: "Accepted", fileManifestId: uploads + 2 };
            }
        }
    );
    const initCursor = f.store.cloneSync();
    initCursor.cursor = 1;
    await f.store.commitSync(initCursor);
    await f.disk.userWrite("private.md", bytes("PRIVATE LOCAL"));
    await f.settings.setSetting("ignorePatterns", ["private.md"]);
    for (let pass = 0; pass < 2; pass++) {
        await runOneSync(f);
        manifestSent = true;
        assert.equal(uploads, 0);
        assert.equal(downloads, 0);
        assert.deepEqual(
            f.disk.userFiles(),
            new Map([["private.md", bytes("PRIVATE LOCAL")]])
        );
    }
    await f.settings.setSetting("ignorePatterns", []);
    await runOneSync(f);
    assert.equal(downloads, 1);
    assert.deepEqual(
        f.disk.userFiles().get("private.md"),
        bytes("REMOTE IGNORED")
    );
    assert(
        [...f.disk.userFiles().values()].some(
            (content) => new TextDecoder().decode(content) === "PRIVATE LOCAL"
        )
    );
});

test("moving a materialized file out of an ignored path can publish its new path", async () => {
    const pushed: Record<string, string | null>[] = [];
    const f = await fixture(
        { "private.md": "LOCAL" },
        {
            getEvents: async () => ({
                headEventId: 0,
                endEventId: 0,
                events: []
            }),
            pushFileManifest: async (request) => {
                pushed.push(request.changes);
                return { type: "Accepted", fileManifestId: 2 };
            }
        }
    );
    const seed = f.store.cloneSync();
    seed.docs.private.baseContent = {
        version: 1,
        hash: seed.docs.private.observedHash!
    };
    await f.store.commitSync(seed);
    await f.settings.setSetting("ignorePatterns", ["private.md"]);
    await runOneSync(f);
    assert.equal(pushed.length, 0);

    await f.disk.userRename("private.md", "public.md");
    await f.loop.syncLocallyUpdatedFile({
        oldPath: "private.md",
        relativePath: "public.md"
    });
    await runOneSync(f);
    assert.deepEqual(pushed, [{ private: "public.md" }]);
});

for (const phase of ["before", "durable"] as const) {
    test(`restarting after a ${phase} application save failure does not repeat conflicting text`, async () => {
        const batch: EventBatch = {
            headEventId: 2,
            endEventId: 2,
            events: [
                {
                    eventId: 1,
                    requestId: "base",
                    type: SyncEventType.Content,
                    document: head("a", 1, "a")
                },
                {
                    eventId: 2,
                    requestId: "remote",
                    type: SyncEventType.Content,
                    document: head("a", 2, "x")
                }
            ]
        };
        const service = {
            getEvents: async (after: number) =>
                after === 0
                    ? batch
                    : { headEventId: 2, endEventId: 2, events: [] },
            getDocumentVersionContent: async ({
                vaultUpdateId
            }: {
                vaultUpdateId: number;
            }) => bytes(vaultUpdateId === 1 ? "a" : "x"),
            putFileContent: async () => ({
                type: "Accepted" as const,
                ...head("a", 3, "bx")
            })
        };
        let f = await fixture({ "a.md": "b" }, service);
        const seed = f.store.cloneSync();
        seed.docs.a.baseContent = {
            version: 1,
            hash: (await toHashedSnapshot({ content: bytes("a") })).hash
        };
        await f.store.commitSync(seed);
        let failed = false;
        f.persistence.boundary = (label) => {
            const written =
                new TextDecoder().decode(f.disk.userFiles().get("a.md")) ===
                "bx";
            if (!failed && label === `${phase}:save` && written) {
                failed = true;
                throw new Error("application save failed");
            }
        };
        await assert.rejects(runOneSync(f), /application save failed/);
        const merged = f.disk.userFiles().get("a.md")!;
        assert.deepEqual(merged, bytes("bx"));
        f.persistence.boundary = () => {};
        f = await fixture({}, service, f);
        await runOneSync(f);
        assert.deepEqual(f.disk.userFiles().get("a.md"), merged);
        assert.equal(f.store.state.cursor, 3);
    });
}

for (const operation of ["delete", "write", "rename"] as const) {
    test(`a notified move/recreate during a document ${operation} preserves the replacement`, async () => {
        const f = await fixture({ "a.bin": "A", "b.bin": "B" });
        const expected = await toHashedSnapshot((await f.disk.read("b.bin"))!);
        const next = f.store.cloneSync();
        next.cursor = 2;
        next.docs.a.path = "remote-a.bin";
        if (operation === "delete") {
            delete next.docs.b.path;
            delete next.docs.b.observedHash;
        }
        if (operation === "rename") next.docs.b.path = "remote-b.bin";
        const writes: Partial<Record<string, PlannedContentWrite>> =
            operation === "write"
                ? {
                      b: {
                          expected,
                          replacement: await toHashedSnapshot({
                              content: bytes("REMOTE B")
                          })
                      }
                  }
                : {};
        let revision = 0;
        const expectedRevision = revision;
        let changed = false;
        f.disk.boundary = async (label) => {
            if (changed || label !== "read:stat:b.bin") return;
            changed = true;
            revision++;
            await f.disk.userRename("b.bin", "user-b.bin");
            await f.loop.syncLocallyUpdatedFile({
                oldPath: "b.bin",
                relativePath: "user-b.bin"
            });
            await f.disk.userWrite("b.bin", bytes("UNRELATED NEW DOCUMENT"));
            await f.loop.syncLocallyCreatedFile("b.bin");
        };
        await assert.rejects(
            runApply(f, next, writes, () => {
                if (revision !== expectedRevision)
                    throw new LocalChangesDuringReconciliation();
            }),
            LocalChangesDuringReconciliation
        );
        assert(changed);
        assert.deepEqual(
            f.disk.userFiles().get("b.bin"),
            bytes("UNRELATED NEW DOCUMENT")
        );
        assert.deepEqual(f.disk.userFiles().get("user-b.bin"), bytes("B"));
        f.disk.boundary = () => {};
        await rescan(f);
        assert.equal(f.store.state.docs.b?.path, "user-b.bin");
        assert.notEqual(f.store.findDocumentId("b.bin"), "b");
        assert.equal(f.store.state.cursor, 0);
    });
}

for (const protection of ["ignored", "oversized"] as const) {
    for (const dirty of [false, true]) {
        test(`${protection} ${dirty ? "dirty" : "clean"} content survives deferred history recovery and restart`, async () => {
            const original = "OLD BRANCH BASE";
            const local = dirty ? "UNSENT LOCAL EDIT" : original;
            const remote = "RESTORED REMOTE";
            let mismatch = true;
            const snapshot: VaultSnapshot = {
                headEventId: 4,
                fileManifest: { fileManifestId: 4, entries: { a: "a.bin" } },
                documents: [head("a", 3, remote)]
            };
            const service = {
                getEvents: async (after: number) => {
                    if (mismatch) {
                        mismatch = false;
                        throw new ServerHistoryChangedError("restored");
                    }
                    const headId = Math.max(4, after);
                    return {
                        headEventId: headId,
                        endEventId: headId,
                        events: []
                    };
                },
                getVaultSnapshot: async () => snapshot,
                getDocumentVersionContent: async () => bytes(remote),
                putFileContent: async (id: string) => ({
                    type: "Accepted" as const,
                    ...head(id, 5, local)
                }),
                pushFileManifest: async () => ({
                    type: "Accepted" as const,
                    fileManifestId: 6
                })
            };
            let f = await fixture({ "a.bin": local }, service);
            const seed = f.store.cloneSync();
            seed.docs.a.baseContent = {
                version: 10,
                hash: (await toHashedSnapshot({ content: bytes(original) }))
                    .hash
            };
            await f.store.commitSync(seed);
            if (protection === "ignored")
                await f.settings.setSetting("ignorePatterns", ["a.bin"]);
            else await f.settings.setSetting("maxFileSizeMB", 0);

            await runOneSync(f);
            assert.deepEqual(f.disk.userFiles().get("a.bin"), bytes(local));

            // Restart with protection lifted.
            f = await fixture({}, service, f);
            await runOneSync(f);
            assert.deepEqual(f.disk.userFiles().get("a.bin"), bytes(remote));
            const recovered = Object.entries(
                localFileManifestEntries(f.store.state)
            ).filter(([id]) => id !== "a");
            assert.equal(recovered.length, dirty ? 1 : 0);
            if (dirty)
                assert.deepEqual(
                    f.disk.userFiles().get(recovered[0][1]),
                    bytes(local)
                );
            await runOneSync(f);
            assert.equal(f.disk.userFiles().size, dirty ? 2 : 1);
        });
    }
}

test("a clean document absent from a restored snapshot follows remote deletion without publishing missing content", async () => {
    let mismatch = true;
    let uploads = 0;
    const f = await fixture(
        { "a.bin": "CLEAN OLD BRANCH" },
        {
            getEvents: async () => {
                if (mismatch) {
                    mismatch = false;
                    throw new ServerHistoryChangedError("restored");
                }
                return { headEventId: 0, endEventId: 0, events: [] };
            },
            getVaultSnapshot: async () => ({
                headEventId: 0,
                fileManifest: { fileManifestId: 0, entries: {} },
                documents: []
            }),
            putFileContent: async () => {
                uploads++;
                throw new Error("must not upload");
            },
            pushFileManifest: async () => {
                uploads++;
                throw new Error("must not push manifest");
            }
        }
    );
    const seed = f.store.cloneSync();
    seed.docs.a.baseContent = {
        version: 10,
        hash: seed.docs.a.observedHash!
    };
    await f.store.commitSync(seed);
    await runOneSync(f);
    assert.equal(uploads, 0);
    assert.equal(f.store.state.inFlight, undefined);
    assert.equal(f.disk.userFiles().size, 0);
});

for (const protection of ["eligible", "ignored", "oversized"] as const) {
    test(`restoring history preserves a ${protection} new file whose content was accepted before its membership`, async () => {
        let mismatch = true;
        const uploadedIds: { id: string; parentVersionId: number | null }[] =
            [];
        const f = await fixture(
            { "a.bin": "NEW LOCAL DOCUMENT" },
            {
                getEvents: async (after: number) => {
                    if (mismatch) {
                        mismatch = false;
                        throw new ServerHistoryChangedError("restored");
                    }
                    return {
                        headEventId: after,
                        endEventId: after,
                        events: []
                    };
                },
                getVaultSnapshot: async () => ({
                    headEventId: 0,
                    fileManifest: { fileManifestId: 0, entries: {} },
                    documents: []
                }),
                putFileContent: async (id, req) => {
                    uploadedIds.push({
                        id,
                        parentVersionId: req.parentVersionId
                    });
                    return {
                        type: "Accepted",
                        ...head(id, 1, "NEW LOCAL DOCUMENT")
                    };
                },
                pushFileManifest: async () => ({
                    type: "Accepted",
                    fileManifestId: 2
                })
            }
        );
        const seed = f.store.cloneSync();
        seed.remoteManifest = { fileManifestId: 0, entries: {} };
        delete seed.docs.a.basePath;
        seed.docs.a.baseContent = {
            version: 1,
            hash: seed.docs.a.observedHash!
        };
        await f.store.commitSync(seed);
        if (protection === "ignored")
            await f.settings.setSetting("ignorePatterns", ["a.bin"]);
        if (protection === "oversized")
            await f.settings.setSetting("maxFileSizeMB", 0);

        await runOneSync(f);
        await f.settings.setSettings({ ignorePatterns: [], maxFileSizeMB: 10 });
        await runOneSync(f);
        assert.deepEqual(
            f.disk.userFiles().get("a.bin"),
            bytes("NEW LOCAL DOCUMENT")
        );
        assert.equal(uploadedIds.length, 1);
        assert.notEqual(uploadedIds[0].id, "a");
        assert.equal(uploadedIds[0].parentVersionId, null);
    });
}

test("delete/recreate after an uncertain application save does not reuse the deleted identity", async () => {
    const f = await fixture({ "a.md": "SAME BYTES" });
    const next = f.store.cloneSync();
    next.docs.a.path = "renamed.md";
    f.persistence.boundary = (label) => {
        if (label === "durable:save")
            throw new Error("lost save acknowledgement");
    };
    await assert.rejects(runApply(f, next), /lost save acknowledgement/);
    f.persistence.boundary = () => {};
    await f.disk.userDelete("renamed.md");
    await f.loop.syncLocallyDeletedFile("renamed.md");
    await f.disk.userWrite("renamed.md", bytes("SAME BYTES"));
    await f.loop.syncLocallyCreatedFile("renamed.md");
    await f.loop.reloadLocalState();
    await rescan(f);
    assert.notEqual(f.store.findDocumentId("renamed.md"), "a");
    assert.deepEqual(f.disk.userFiles().get("renamed.md"), bytes("SAME BYTES"));
});

test("an aborted atomic update retains its merge base and replays every remote event", async () => {
    const f = await fixture({ "a.md": "A", "b.md": "base\n", "c.md": "C" });
    const expected = await toHashedSnapshot((await f.disk.read("b.md"))!);
    const seed = f.store.cloneSync();
    seed.docs.b.baseContent = { version: 1, hash: expected.hash };
    await f.store.commitSync(seed);

    const next = f.store.cloneSync();
    next.docs.a.path = "remote-a.md";
    next.cursor = 2;
    next.docs.b.baseContent = { version: 2, hash: "new-head" };
    let revision = 0;
    const expectedRevision = revision;
    let changed = false;
    f.disk.boundary = async (label) => {
        if (changed || label !== "read:snapshot:b.md") return;
        changed = true;
        revision++;
        await f.disk.userRename("c.md", "user-c.md");
        await f.loop.syncLocallyUpdatedFile({
            oldPath: "c.md",
            relativePath: "user-c.md"
        });
    };
    await assert.rejects(
        runApply(
            f,
            next,
            {
                b: {
                    expected,
                    replacement: await toHashedSnapshot({
                        content: bytes("remote\nbase\n")
                    })
                }
            },
            () => {
                if (revision !== expectedRevision)
                    throw new LocalChangesDuringReconciliation();
            }
        ),
        LocalChangesDuringReconciliation
    );
    assert.equal(f.store.state.docs.b?.baseContent?.version, 1);
    assert.equal(f.store.state.cursor, 0);
    assert.deepEqual(f.disk.userFiles().get("b.md"), bytes("base\n"));
});
