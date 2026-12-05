import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, bytes, head } from "./sync-fixture";
import { toHashedSnapshot } from "../sync-client/src/snapshot";
import { LocalChangesDuringReconciliation } from "../sync-client/src/errors/errors";
import type { FileManifest } from "../sync-client/src/services/types/FileManifest";
import type { EventBatch } from "../sync-client/src/services/types/EventBatch";
import type { RemoteApplicationOptions } from "../sync-client/src/sync-operations/remote-changes";
import { SyncPhase } from "../sync-client/src/sync-operations/sync-scheduler";
import { SyncEventType } from "../sync-client/src/services/protocol-types";

type Fixture = Awaited<ReturnType<typeof fixture>>;
const recovery = (f: Fixture) =>
    f.syncer as unknown as {
        recoverServerHistory(): Promise<void>;
        applyRemoteChanges(
            manifest: FileManifest,
            options: RemoteApplicationOptions
        ): Promise<void>;
    };

for (const operation of [
    "delete",
    "write",
    "atomicUpdateText",
    "rename"
] as const) {
    test(`a notified move/recreate before ${operation} prevents the filesystem call`, async (t) => {
        const source = operation === "atomicUpdateText" ? "b.md" : "b.bin";
        const f = await fixture({ "a.bin": "A", [source]: "B" });
        const planningLocalEventRevision = f.localEvents.revision;
        const next = f.database.cloneState();
        next.lastSeenUpdateId = 2;
        next.actualFileManifest.a = "remote-a.bin";
        if (operation === "delete") delete next.actualFileManifest.b;
        if (operation === "rename") next.actualFileManifest.b = "remote-b.bin";
        const writes =
            operation === "write" || operation === "atomicUpdateText"
                ? {
                      b: {
                          expected: (await f.files.readSnapshot(source))!,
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
        const method = operation === "delete" ? "deleteFile" : operation;
        const mutation = t.mock.method(f.files.fs, method);
        const otherMutations = t.mock.method(
            f.files.fs,
            operation === "atomicUpdateText" ? "write" : "atomicUpdateText"
        );
        let changed = false;
        f.disk.boundary = async (label) => {
            if (changed || label !== boundary) return;
            changed = true;
            await f.disk.userRename(source, "user-b.bin");
            await f.syncer.syncLocallyUpdatedFile({
                oldPath: source,
                relativePath: "user-b.bin"
            });
            await f.disk.userWrite(source, bytes("UNRELATED NEW DOCUMENT"));
            await f.syncer.syncLocallyCreatedFile(source);
        };
        await assert.rejects(
            f.files.executeFilePlan(
                next,
                writes,
                f.localEvents,
                planningLocalEventRevision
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
        await f.internals.refreshLocalFiles();
        assert.equal(f.database.state.actualFileManifest.b, "user-b.bin");
        assert.notEqual(f.database.findDocumentId(source), "b");
        assert.equal(f.database.state.lastSeenUpdateId, 0);
    });
}

for (const operation of ["conflict rename", "directory pruning"] as const) {
    test(`a notified create before ${operation} prevents the filesystem call`, async (t) => {
        const f = await fixture({ "a.md": "A", "b.md": "B" });
        const next = f.database.cloneState();
        if (operation === "conflict rename") {
            next.actualFileManifest = { a: "b.md", b: "a.md" };
        } else {
            await f.disk.createDirectory("folder/nested");
            next.actualFileManifest.a = "folder";
        }
        const planningLocalEventRevision = f.localEvents.revision;
        const rename = t.mock.method(f.files.fs, "rename");
        const deleteDirectory = t.mock.method(f.files.fs, "deleteDirectory");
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
            await f.disk.userWrite("local.md", bytes("NEW LOCAL DOCUMENT"));
            await f.syncer.syncLocallyCreatedFile("local.md");
        };
        await assert.rejects(
            f.files.executeFilePlan(
                next,
                {},
                f.localEvents,
                planningLocalEventRevision
            ),
            LocalChangesDuringReconciliation
        );
        assert(changed);
        assert.equal(rename.mock.callCount(), 0);
        assert.equal(deleteDirectory.mock.callCount(), 0);
        assert.deepEqual(
            f.disk.userFiles(),
            new Map([
                ["a.md", bytes("A")],
                ["b.md", bytes("B")],
                ["local.md", bytes("NEW LOCAL DOCUMENT")]
            ])
        );
        if (operation === "directory pruning")
            assert.equal(await f.disk.exists("folder/nested"), true);
    });
}

test("a notified create during download destination preparation keeps the new local document", async () => {
    const f = await fixture(
        {},
        {
            getDocumentVersionContent: async () => bytes("REMOTE")
        }
    );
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
                    entries: { remote: "new.md" }
                }
            }
        ]
    };
    let changed = false;
    f.disk.boundary = async (label) => {
        if (changed || label !== "read:stat:new.md") return;
        changed = true;
        await f.disk.userWrite("new.md", bytes("NEW LOCAL DOCUMENT"));
        await f.syncer.syncLocallyCreatedFile("new.md");
    };
    await assert.rejects(
        f.internals.applyEventBatch(batch),
        LocalChangesDuringReconciliation
    );
    assert(changed);
    assert.deepEqual(
        f.disk.userFiles().get("new.md"),
        bytes("NEW LOCAL DOCUMENT")
    );
    await f.internals.applyEventBatch(batch);
    const local = Object.entries(f.database.state.actualFileManifest).find(
        ([id]) => id !== "remote"
    );
    assert(local);
    assert.deepEqual(
        f.disk.userFiles().get(local[1]),
        bytes("NEW LOCAL DOCUMENT")
    );
    assert.deepEqual(
        f.disk.userFiles().get(f.database.state.actualFileManifest.remote),
        bytes("REMOTE")
    );
});

test("an incoming ignored document stays ignored through conflict allocation and upload planning", async () => {
    let downloads = 0;
    const f = await fixture(
        {},
        {
            getDocumentMetadata: async (id) => head(id, 1, "REMOTE IGNORED"),
            getDocumentVersionContent: async () => {
                downloads++;
                return bytes("REMOTE IGNORED");
            }
        }
    );
    await f.disk.userWrite("private.md", bytes("PRIVATE LOCAL"));
    await f.settings.setSetting("ignorePatterns", ["private.md"]);
    const manifest = { fileManifestId: 2, entries: { remote: "private.md" } };
    for (let pass = 0; pass < 2; pass++) {
        await f.internals.applyRemoteChanges(manifest);
        f.internals.scheduler.phase = SyncPhase.Idle;
        assert.equal(await f.internals.prepareNextUpload(), false);
        assert.equal(downloads, 0);
        assert.deepEqual(
            f.disk.userFiles(),
            new Map([["private.md", bytes("PRIVATE LOCAL")]])
        );
    }
    await f.settings.setSetting("ignorePatterns", []);
    await f.internals.applyRemoteChanges(manifest);
    assert.equal(downloads, 1);
    assert.equal(f.database.state.excluded?.remote, undefined);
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
    const f = await fixture({ "private.md": "LOCAL" });
    f.database.state.documents.private.base = {
        vaultUpdateId: 1,
        hash: f.database.state.documents.private.observedHash!
    };
    await f.settings.setSetting("ignorePatterns", ["private.md"]);
    await f.internals.applyRemoteChanges(f.database.state.parentFileManifest);
    await f.disk.userRename("private.md", "public.md");
    await f.syncer.syncLocallyUpdatedFile({
        oldPath: "private.md",
        relativePath: "public.md"
    });
    await f.internals.applyRemoteChanges(f.database.state.parentFileManifest);
    f.internals.scheduler.phase = SyncPhase.Idle;
    assert.equal(await f.internals.prepareNextUpload(), true);
    const pending = f.database.state.pending;
    assert(pending?.type === SyncEventType.FileManifest);
    assert.deepEqual(pending.request.entries, { private: "public.md" });
});

for (const phase of ["before", "durable"] as const) {
    test(`restarting after a ${phase} application save failure does not repeat conflicting text`, async () => {
        const service = {
            getDocumentVersionContent: async ({
                vaultUpdateId
            }: {
                vaultUpdateId: number;
            }) => bytes(vaultUpdateId === 1 ? "a" : "x")
        };
        let f = await fixture({ "a.md": "b" }, service);
        f.database.state.documents.a.base = {
            vaultUpdateId: 1,
            hash: (await toHashedSnapshot({ content: bytes("a") })).hash
        };
        await f.database.save();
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
        let saves = 0;
        f.persistence.boundary = (label) => {
            if (label === `${phase}:save` && ++saves === 2) {
                throw new Error("application save failed");
            }
        };
        await assert.rejects(
            f.internals.applyEventBatch(batch),
            /application save failed/
        );
        const merged = f.disk.userFiles().get("a.md")!;
        assert.deepEqual(merged, bytes("bx"));
        f.persistence.boundary = () => {};
        f = await fixture({}, service, f);
        await f.internals.applyEventBatch(batch);
        assert.deepEqual(f.disk.userFiles().get("a.md"), merged);
        assert.equal(f.database.state.lastSeenUpdateId, 2);
    });
}

for (const operation of ["delete", "write", "rename"] as const) {
    test(`a notified move/recreate during a document ${operation} preserves the replacement`, async () => {
        const f = await fixture({ "a.bin": "A", "b.bin": "B" });
        const planningLocalEventRevision = f.localEvents.revision;
        const expected = (await f.files.readSnapshot("b.bin"))!;
        const next = f.database.cloneState();
        next.lastSeenUpdateId = 2;
        next.actualFileManifest.a = "remote-a.bin";
        if (operation === "delete") delete next.actualFileManifest.b;
        if (operation === "rename") next.actualFileManifest.b = "remote-b.bin";
        const writes =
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
        let changed = false;
        f.disk.boundary = async (label) => {
            if (changed || label !== "read:stat:b.bin") return;
            changed = true;
            await f.disk.userRename("b.bin", "user-b.bin");
            await f.syncer.syncLocallyUpdatedFile({
                oldPath: "b.bin",
                relativePath: "user-b.bin"
            });
            await f.disk.userWrite("b.bin", bytes("UNRELATED NEW DOCUMENT"));
            await f.syncer.syncLocallyCreatedFile("b.bin");
        };
        try {
            await f.files.executeFilePlan(
                next,
                writes,
                f.localEvents,
                planningLocalEventRevision
            );
        } catch (error) {
            assert(error instanceof LocalChangesDuringReconciliation);
        }
        assert(changed);
        assert.deepEqual(
            f.disk.userFiles().get("b.bin"),
            bytes("UNRELATED NEW DOCUMENT")
        );
        assert.deepEqual(f.disk.userFiles().get("user-b.bin"), bytes("B"));
        await f.internals.refreshLocalFiles();
        assert.equal(f.database.state.actualFileManifest.b, "user-b.bin");
        assert.notEqual(f.database.findDocumentId("b.bin"), "b");
        // An interrupted batch must not acknowledge remote events it did not apply.
        assert.equal(f.database.state.lastSeenUpdateId, 0);
    });
}

for (const protection of ["ignored", "oversized"] as const) {
    for (const dirty of [false, true]) {
        test(`${protection} ${dirty ? "dirty" : "clean"} content survives deferred history recovery and restart`, async () => {
            const original = "OLD BRANCH BASE";
            const local = dirty ? "UNSENT LOCAL EDIT" : original;
            const remote = "RESTORED REMOTE";
            const service = {
                getDocumentVersionContent: async () => bytes(remote)
            };
            let f = await fixture({ "a.bin": local }, service);
            f.database.state.documents.a.base = {
                vaultUpdateId: 10,
                hash: (await toHashedSnapshot({ content: bytes(original) }))
                    .hash
            };
            await f.database.save();
            const protect = async () => {
                if (protection === "ignored")
                    await f.settings.setSetting("ignorePatterns", ["a.bin"]);
                else await f.settings.setSetting("maxFileSizeMB", 0);
            };
            await protect();
            await recovery(f).recoverServerHistory();
            const snapshot = {
                headEventId: 4,
                fileManifest: { fileManifestId: 4, entries: { a: "a.bin" } },
                documents: [head("a", 3, remote)]
            };
            await recovery(f).applyRemoteChanges(snapshot.fileManifest, {
                cursor: 4,
                initial: snapshot
            });
            assert.deepEqual(f.disk.userFiles().get("a.bin"), bytes(local));
            f = await fixture({}, service, f);
            await f.internals.applyRemoteChanges(snapshot.fileManifest);
            assert.deepEqual(f.disk.userFiles().get("a.bin"), bytes(remote));
            const recovered = Object.entries(
                f.database.state.actualFileManifest
            ).filter(([id]) => id !== "a");
            assert.equal(recovered.length, dirty ? 1 : 0);
            if (dirty)
                assert.deepEqual(
                    f.disk.userFiles().get(recovered[0][1]),
                    bytes(local)
                );
            await f.internals.applyRemoteChanges(snapshot.fileManifest);
            assert.equal(f.disk.userFiles().size, dirty ? 2 : 1);
        });
    }
}

test("a clean document absent from a restored snapshot follows remote deletion without publishing missing content", async () => {
    const f = await fixture({ "a.bin": "CLEAN OLD BRANCH" });
    f.database.state.documents.a.base = {
        vaultUpdateId: 10,
        hash: f.database.state.documents.a.observedHash!
    };
    await f.database.save();
    await recovery(f).recoverServerHistory();
    const snapshot = {
        headEventId: 0,
        fileManifest: { fileManifestId: 0, entries: {} },
        documents: []
    };
    await recovery(f).applyRemoteChanges(snapshot.fileManifest, {
        cursor: 0,
        initial: snapshot
    });
    f.internals.scheduler.phase = SyncPhase.Idle;
    assert.equal(await f.internals.prepareNextUpload(), false);
    assert.equal(f.database.state.pending, undefined);
    assert.equal(f.disk.userFiles().size, 0);
});

for (const protection of ["eligible", "ignored", "oversized"] as const) {
    test(`restoring history preserves a ${protection} new file whose content was accepted before its membership`, async () => {
        const f = await fixture({ "a.bin": "NEW LOCAL DOCUMENT" });
        // The initial content upload succeeded, but membership is still local work.
        f.database.state.parentFileManifest = {
            fileManifestId: 0,
            entries: {}
        };
        f.database.state.documents.a.base = {
            vaultUpdateId: 1,
            hash: f.database.state.documents.a.observedHash!
        };
        await f.database.save();
        if (protection === "ignored")
            await f.settings.setSetting("ignorePatterns", ["a.bin"]);
        if (protection === "oversized")
            await f.settings.setSetting("maxFileSizeMB", 0);
        await recovery(f).recoverServerHistory();
        const snapshot = {
            headEventId: 0,
            fileManifest: { fileManifestId: 0, entries: {} },
            documents: []
        };
        await recovery(f).applyRemoteChanges(snapshot.fileManifest, {
            cursor: 0,
            initial: snapshot
        });
        await f.settings.setSettings({ ignorePatterns: [], maxFileSizeMB: 10 });
        await f.internals.applyRemoteChanges(snapshot.fileManifest);
        assert.deepEqual(
            f.disk.userFiles().get("a.bin"),
            bytes("NEW LOCAL DOCUMENT")
        );
        f.internals.scheduler.phase = SyncPhase.Idle;
        assert.equal(await f.internals.prepareNextUpload(), true);
        const { pending } = f.database.state;
        assert(pending?.type === SyncEventType.Content);
        assert.notEqual(pending.documentId, "a");
        assert.equal(pending.request.parentVersionId, null);
    });
}

test("delete/recreate after an uncertain application save does not reuse the deleted identity", async () => {
    const f = await fixture({ "a.md": "SAME BYTES" });
    const planningLocalEventRevision = f.localEvents.revision;
    const next = f.database.cloneState();
    next.actualFileManifest.a = "renamed.md";
    f.persistence.boundary = (label) => {
        if (label === "durable:save")
            throw new Error("lost save acknowledgement");
    };
    await assert.rejects(
        f.files.executeFilePlan(
            next,
            {},
            f.localEvents,
            planningLocalEventRevision
        ),
        /lost save acknowledgement/
    );
    f.persistence.boundary = () => {};
    await f.disk.userDelete("renamed.md");
    await f.syncer.syncLocallyDeletedFile("renamed.md");
    await f.disk.userWrite("renamed.md", bytes("SAME BYTES"));
    await f.syncer.syncLocallyCreatedFile("renamed.md");
    await f.syncer.reloadLocalState();
    await f.internals.refreshLocalFiles();
    assert.notEqual(f.database.findDocumentId("renamed.md"), "a");
    assert.deepEqual(f.disk.userFiles().get("renamed.md"), bytes("SAME BYTES"));
});

test("an aborted atomic update retains its merge base and replays every remote event", async () => {
    const f = await fixture({ "a.md": "A", "b.md": "base\n", "c.md": "C" });
    const planningLocalEventRevision = f.localEvents.revision;
    const expected = (await f.files.readSnapshot("b.md"))!;
    f.database.state.documents.b.base = {
        vaultUpdateId: 1,
        hash: expected.hash
    };
    await f.database.save();
    const next = f.database.cloneState();
    next.actualFileManifest.a = "remote-a.md";
    next.lastSeenUpdateId = 2;
    next.documents.b.base = { vaultUpdateId: 2, hash: "new-head" };
    let changed = false;
    f.disk.boundary = async (label) => {
        if (changed || label !== "read:snapshot:b.md") return;
        changed = true;
        await f.disk.userRename("c.md", "user-c.md");
        await f.syncer.syncLocallyUpdatedFile({
            oldPath: "c.md",
            relativePath: "user-c.md"
        });
    };
    await assert.rejects(
        f.files.executeFilePlan(
            next,
            {
                b: {
                    expected,
                    replacement: await toHashedSnapshot({
                        content: bytes("remote\nbase\n")
                    })
                }
            },
            f.localEvents,
            planningLocalEventRevision
        ),
        LocalChangesDuringReconciliation
    );
    assert.equal(f.database.state.documents.b.base?.vaultUpdateId, 1);
    assert.equal(f.database.state.lastSeenUpdateId, 0);
    assert.deepEqual(f.disk.userFiles().get("b.md"), bytes("base\n"));
});
