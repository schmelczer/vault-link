import { parseVaultUpdateId, parseRelativePath } from "../../src/domain";
import { testId, testHash } from "../values";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    bytes,
    fileFixture,
    MemoryDisk,
    MemoryPersistence,
    setSyncBase,
    vaultDoc
} from "../test-helpers";
import { ClientStore } from "../../src/persistence/store";
import { createEmptySyncState } from "../../src/persistence/state";
import { getVaultKey } from "../../src/persistence/settings";
import { SyncError } from "../../src/errors/errors";
import { SyncType } from "../../src/tracing/sync-history";
import { applyFilePlan } from "../../src/file-operations/file-apply";
import type { FileStreams } from "../../src/file-operations/streams";
import { toHashedSnapshot } from "../../src/utils/content-utils";

const defaultKey = getVaultKey(undefined);

describe("applyFilePlan", () => {
    it("applies edits in scan order even when document IDs sort in reverse", async () => {
        const disk = new MemoryDisk();
        const initial = createEmptySyncState(defaultKey);
        const first = vaultDoc("z", "first.md", 1, "old");
        const second = vaultDoc("a", "second.md", 2, "old");

        for (const doc of [first, second]) {
            await disk.userWrite(doc.path, bytes("old"));
            initial.docs[doc.documentId] = {
                kind: "present",
                path: doc.path,
                observedHash: doc.contentHash
            };
            setSyncBase(initial, doc);
        }

        const store = await ClientStore.load(
            new MemoryPersistence({ sync: initial })
        );
        const { context, journal, manifest } = fileFixture(
            disk,
            store,
            {
                [first.documentId]: vaultDoc("z", first.path, 3, "new"),
                [second.documentId]: vaultDoc("a", second.path, 4, "new")
            },
            { 3: bytes("new") }
        );

        await assert.rejects(
            applyFilePlan(context, journal, manifest),
            /Unexpected download of version 4/
        );

        assert.deepEqual(disk.userFiles().get(first.path), bytes("new"));
        assert.deepEqual(disk.userFiles().get(second.path), bytes("old"));
    });

    it("journals a conflicting three-way merge before publication and commits cleanly", async () => {
        const disk = new MemoryDisk();
        const base = await toHashedSnapshot({
            content: bytes("line1\nmiddle\nline3\n")
        });
        const local = await toHashedSnapshot({
            content: bytes("LOCAL\nmiddle\nline3\n")
        });
        const remote = await toHashedSnapshot({
            content: bytes("line1\nmiddle\nREMOTE\n")
        });
        await disk.userWrite("note.md", local.content);

        const initial = createEmptySyncState(defaultKey);
        initial.headEventId = parseVaultUpdateId(1);

        initial.docs[testId("a")] = {
            kind: "present",
            path: parseRelativePath("note.md"),
            basePath: parseRelativePath("note.md"),
            baseVersion: parseVaultUpdateId(1),
            observedHash: local.hash,
            baseContent: { version: parseVaultUpdateId(1), hash: base.hash }
        };

        const persistence = new MemoryPersistence({ sync: initial });
        const store = await ClientStore.load(persistence);

        const savedPendingMerges: boolean[] = [];

        persistence.boundary = (label): void => {
            if (label === "durable:save") {
                savedPendingMerges.push(
                    persistence.snapshot().sync?.inFlight?.[testId("a")]
                        ?.kind === "write"
                );
            }
        };

        const target = {
            [testId("a")]: vaultDoc(
                "a",
                "note.md",
                2,
                "line1\nmiddle\nREMOTE\n"
            )
        };

        const { context, journal, manifest } = fileFixture(
            disk,
            store,
            target,
            {
                1: base.content,
                2: remote.content
            }
        );

        const { changes } = await applyFilePlan(context, journal, manifest);

        assert.deepEqual(
            [...changes.values()],
            [{ type: SyncType.UPDATE, relativePath: "note.md" }]
        );
        assert.equal(savedPendingMerges[0], true);
        assert.equal(savedPendingMerges.at(-1), false);
        assert.equal(store.state.inFlight, undefined);
        assert.equal(
            new TextDecoder().decode(disk.userFiles().get("note.md")),
            "LOCAL\nmiddle\nREMOTE\n"
        );
    });

    it("rescans a late path collision without modifying the remote snapshot", async () => {
        const disk = new MemoryDisk();
        const store = await ClientStore.load(new MemoryPersistence());
        const { context, journal, manifest } = fileFixture(
            disk,
            store,
            { [testId("a")]: vaultDoc("a", "note.md", 1, "remote") },
            { 1: bytes("remote") }
        );
        Object.freeze(manifest.remoteDocs[testId("a")]);
        await disk.userWrite("note.md", bytes("local"));

        await assert.rejects(
            applyFilePlan(context, journal, manifest),
            SyncError.isLocalChange
        );

        assert.equal(manifest.remoteDocs[testId("a")]?.path, "note.md");
        assert.equal(store.state.docs[testId("a")], undefined);
        assert.deepEqual(disk.userFiles().get("note.md"), bytes("local"));
        assert.equal(disk.userFiles().size, 1);
    });

    for (const outcome of [
        "unchanged",
        "written",
        "preserved",
        "deferred",
        "failed"
    ]) {
        it(`releases each staged file once when an update is ${outcome}`, async (t) => {
            const disk = new MemoryDisk();
            const local = await toHashedSnapshot({ content: bytes("old") });
            const remote =
                outcome === "unchanged"
                    ? local
                    : await toHashedSnapshot({ content: bytes("new") });
            await disk.userWrite("file.bin", local.content);

            const initial = createEmptySyncState(defaultKey);
            initial.docs[testId("a")] = {
                kind: "present",
                path: parseRelativePath("file.bin"),
                basePath: parseRelativePath("file.bin"),
                baseVersion: parseVaultUpdateId(1),
                observedHash: local.hash,
                baseContent: {
                    version: parseVaultUpdateId(1),
                    hash:
                        outcome === "preserved"
                            ? testHash("different base")
                            : local.hash
                }
            };
            const store = await ClientStore.load(
                new MemoryPersistence({ sync: initial })
            );

            const events: string[] = [];
            const publish = t.mock.fn(
                async (path: string, expectedHash: string | undefined) => {
                    if (outcome === "deferred") {
                        throw new DOMException("Full", "QuotaExceededError");
                    }

                    if (outcome === "failed") {
                        throw new Error("Publication failed");
                    }

                    const expected =
                        expectedHash === undefined ? undefined : local.content;
                    await disk.writeIfUnchanged(path, expected, remote);
                }
            );

            const streams: FileStreams = {
                inspect: async () => ({
                    hash: local.hash,
                    size: local.content.length,
                    pump: async () => assert.fail("Unexpected upload")
                }),
                stage: async () => {
                    events.push("stage");

                    return {
                        hash: remote.hash,
                        size: remote.content.length,
                        publish,
                        dispose: (): void => {
                            events.push("dispose");
                        }
                    };
                },
                delete: async () => assert.fail("Unexpected deletion")
            };

            const { context, journal, manifest } = fileFixture(
                Object.assign(disk, { streams }),
                store,
                {
                    [testId("a")]: vaultDoc(
                        "a",
                        "file.bin",
                        2,
                        outcome === "unchanged" ? "old" : "new"
                    )
                }
            );

            const applied = applyFilePlan(context, journal, manifest);
            if (outcome === "failed") {
                await assert.rejects(applied, /Publication failed/u);
            } else {
                await applied;
                assert.equal(
                    context.deferred.reasons.has(testId("a")),
                    outcome === "deferred"
                );
            }

            assert.deepEqual(
                events,
                outcome === "unchanged" ? [] : ["stage", "dispose"]
            );
            assert.equal(
                publish.mock.callCount(),
                outcome === "unchanged" ? 0 : 1
            );

            const version =
                outcome === "deferred" || outcome === "failed" ? 1 : 2;
            assert.equal(store.state.docs[testId("a")]?.baseVersion, version);

            if (outcome === "preserved") {
                assert.deepEqual(
                    new Set(disk.userFiles().values()),
                    new Set([local.content, remote.content])
                );
            }
        });
    }

    it("defers a download when creating its folder exceeds quota and finishes other files", async () => {
        const disk = new MemoryDisk();
        const store = await ClientStore.load(new MemoryPersistence());
        const target = {
            [testId("a")]: vaultDoc("a", "folder/large.md", 1, "large"),
            [testId("b")]: vaultDoc("b", "small.md", 2, "small")
        };

        disk.boundary = (label): void => {
            if (label === "before:mkdir:folder") {
                throw new DOMException("Full", "QuotaExceededError");
            }
        };

        const { context, journal, manifest } = fileFixture(
            disk,
            store,
            target,
            {
                1: bytes("large"),
                2: bytes("small")
            }
        );

        const { changes } = await applyFilePlan(context, journal, manifest);

        assert.deepEqual(
            [...changes.values()],
            [{ type: SyncType.CREATE, relativePath: "small.md" }]
        );
        assert.deepEqual(
            [...context.deferred.reasons],
            [[testId("a"), { kind: "full", path: "folder/large.md" }]]
        );
        assert.equal(store.state.inFlight, undefined);
        assert.equal(store.state.docs[testId("a")]?.observedHash, undefined);
        assert.equal(store.state.docs[testId("a")]?.baseVersion, undefined);
        assert.equal(store.state.docs[testId("b")]?.baseVersion, 2);
        assert.deepEqual(disk.userFiles().get("small.md"), bytes("small"));
    });

    it("stops before touching disk when saving a write receipt exceeds quota", async () => {
        const disk = new MemoryDisk();
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const { context, journal, manifest } = fileFixture(
            disk,
            store,
            {
                [testId("a")]: vaultDoc("a", "one.md", 1, "one"),
                [testId("b")]: vaultDoc("b", "two.md", 2, "two")
            },
            { 1: bytes("one"), 2: bytes("two") }
        );

        const full = new DOMException("Metadata full", "QuotaExceededError");
        persistence.boundary = (label): void => {
            if (label === "before:save") {
                throw full;
            }
        };

        await assert.rejects(applyFilePlan(context, journal, manifest), full);

        assert.equal(disk.userFiles().size, 0);
        assert.equal(store.state.inFlight, undefined);
        assert.equal(store.state.headEventId, undefined);
        assert.equal(store.documentCount, 0);
    });

    it("compares the planned bytes again before publishing a merge", async () => {
        const disk = new MemoryDisk();
        const base = await toHashedSnapshot({
            content: bytes("hello\nworld\n")
        });
        const remote = await toHashedSnapshot({
            content: bytes("hello\nremote\n")
        });

        await disk.userWrite("note.md", base.content);

        const initial = createEmptySyncState(defaultKey);

        initial.docs[testId("a")] = {
            kind: "present",
            path: parseRelativePath("note.md"),
            observedHash: base.hash,
            baseContent: { version: parseVaultUpdateId(1), hash: base.hash }
        };

        const persistence = new MemoryPersistence({ sync: initial });
        const store = await ClientStore.load(persistence);

        const minimalFs = {
            stat: disk.stat.bind(disk),
            read: disk.read.bind(disk),
            listFilesRecursively: disk.listFilesRecursively.bind(disk),
            createDirectory: disk.createDirectory.bind(disk),
            writeIfUnchanged: disk.writeIfUnchanged.bind(disk),
            renameIfUnchanged: disk.renameIfUnchanged.bind(disk),
            renameDirectory: disk.renameDirectory.bind(disk),
            deleteIfUnchanged: disk.deleteIfUnchanged.bind(disk),
            removeEmptyDirectory: disk.removeEmptyDirectory.bind(disk)
        };

        const target = {
            [testId("a")]: vaultDoc("a", "note.md", 2, "hello\nremote\n")
        };

        const apply = async (): ReturnType<typeof applyFilePlan> => {
            const { context, journal, manifest } = fileFixture(
                minimalFs,
                store,
                target,
                { 2: remote.content }
            );

            return applyFilePlan(context, journal, manifest);
        };

        // Edit between the download's local read and publication.
        let reads = 0;

        disk.boundary = async (label): Promise<void> => {
            if (label === "read:snapshot:note.md" && ++reads === 2) {
                await disk.userWrite("note.md", bytes("new local edit"));
            }
        };

        await assert.rejects(apply(), SyncError.isLocalChange);
        assert.deepEqual(
            disk.userFiles().get("note.md"),
            bytes("new local edit")
        );

        await disk.userWrite("note.md", base.content);
        await apply();

        assert.equal(
            new TextDecoder().decode(disk.userFiles().get("note.md")),
            "hello\nremote\n"
        );
    });

    it("rescans before preserving bytes that changed since the scan", async () => {
        const disk = new MemoryDisk();
        const store = await ClientStore.load(new MemoryPersistence());
        const path = parseRelativePath("file.bin");
        const { context, journal, manifest } = fileFixture(disk, store, {
            [testId("note")]: vaultDoc("note", path, 2, "theirs")
        });
        journal.setDoc(testId("note"), {
            kind: "present",
            path,
            observedHash: testHash("old hash"),
            localId: "local",
            fingerprint: "old revision"
        });
        await disk.userWrite(path, bytes("mine"));

        await assert.rejects(
            applyFilePlan(context, journal, manifest),
            SyncError.localChange(path)
        );

        assert.deepEqual(disk.userFiles().get(path), bytes("mine"));
        assert.equal(store.state.headEventId, undefined);
    });

    it("rejects concurrent edits before executing deletes or renames", async () => {
        const disk = new MemoryDisk();
        const gone = await toHashedSnapshot({ content: bytes("gone") });
        const oldNote = await toHashedSnapshot({ content: bytes("old") });
        const remoteNote = await toHashedSnapshot({
            content: bytes("remote")
        });

        await disk.userWrite("delete-me.md", gone.content);
        await disk.userWrite("note.md", oldNote.content);

        const initial = createEmptySyncState(defaultKey);
        initial.headEventId = parseVaultUpdateId(1);

        initial.docs = {
            [testId("del")]: {
                kind: "present",
                path: parseRelativePath("delete-me.md"),
                basePath: parseRelativePath("delete-me.md"),
                observedHash: gone.hash
            },
            [testId("note")]: {
                kind: "present",
                path: parseRelativePath("note.md"),
                basePath: parseRelativePath("note.md"),
                baseVersion: parseVaultUpdateId(1),
                observedHash: oldNote.hash,
                baseContent: {
                    version: parseVaultUpdateId(1),
                    hash: oldNote.hash
                }
            }
        };

        const persistence = new MemoryPersistence({ sync: initial });
        const store = await ClientStore.load(persistence);

        disk.boundary = async (label): Promise<void> => {
            if (label === "before:write:note.md") {
                await disk.userWrite("note.md", bytes("edited concurrently"));
            }
        };

        const target = {
            [testId("note")]: vaultDoc("note", "note.md", 2, "remote")
        };

        const { context, journal, manifest } = fileFixture(
            disk,
            store,
            target,
            { 2: remoteNote.content }
        );

        await assert.rejects(
            applyFilePlan(context, journal, manifest),
            SyncError.isLocalChange
        );

        // The interrupted write must not advance the checkpoint or execute deletes.
        assert.equal(store.state.headEventId, 1);
        assert.equal(store.state.docs[testId("del")]?.path, "delete-me.md");
        assert.equal(disk.userFiles().has("delete-me.md"), true);
        assert.deepEqual(
            disk.userFiles().get("note.md"),
            bytes("edited concurrently")
        );
    });
});
