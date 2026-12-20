import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryDisk, MemoryPersistence } from "../test-helpers";
import {
    ClientStore,
    createEmptySyncState,
    getVaultKey
} from "../../src/persistence/store";
import { LocalChangesDuringReconciliation } from "../../src/errors/errors";
import { applyFilePlan } from "../../src/file-operations/file-apply";
import type { DownloadPlan } from "../../src/sync-operations/content";
import { toHashedSnapshot } from "../../src/utils/content-utils";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const defaultKey = getVaultKey(undefined);

describe("applyFilePlan", () => {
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
        const merged = await toHashedSnapshot({
            content: bytes("LOCAL\nmiddle\nREMOTE\n")
        });

        await disk.userWrite("note.md", local.content);

        const initial = createEmptySyncState(defaultKey);
        initial.headEventId = 1;

        initial.docs.a = {
            path: "note.md",
            basePath: "note.md",
            baseVersion: 1,
            observedHash: local.hash,
            baseContent: { version: 1, hash: base.hash }
        };

        const persistence = new MemoryPersistence({ sync: initial });
        const store = await ClientStore.load(persistence);

        const savedPendingMerges: boolean[] = [];

        persistence.boundary = (label): void => {
            if (label === "durable:save") {
                savedPendingMerges.push(
                    persistence.snapshot().sync?.inFlight?.a?.kind === "write"
                );
            }
        };

        const target = store.cloneSync();
        target.headEventId = 2;
        assert.ok(target.docs.a);

        target.docs.a.baseVersion = 2;
        target.docs.a.baseContent = { version: 2, hash: remote.hash };

        // The selection has moved since the local snapshot was planned.
        await disk.write("note.md", {
            content: local.content,
            cursors: [{ id: 10, position: local.content.length }]
        });

        await applyFilePlan(
            disk,
            store,
            target,
            new Map([
                [
                    "a",
                    async (): Promise<DownloadPlan> => ({
                        write: {
                            expected: local,
                            replacement: merged,
                            mergeableText: true
                        },
                        baseVersion: 2,
                        baseContent: { version: 2, hash: remote.hash },
                        observedHash: merged.hash
                    })
                ]
            ])
        );

        assert.deepEqual((await disk.read("note.md"))?.cursors, [
            { id: 10, position: merged.content.length }
        ]);
        assert.equal(savedPendingMerges[0], true);
        assert.equal(savedPendingMerges.at(-1), false);
        assert.equal(store.state.inFlight, undefined);
        assert.equal(
            new TextDecoder().decode(disk.userFiles().get("note.md")),
            "LOCAL\nmiddle\nREMOTE\n"
        );
    });

    it("falls back to read/write when fs.atomicUpdateText is omitted", async () => {
        const disk = new MemoryDisk();
        const base = await toHashedSnapshot({
            content: bytes("hello\nworld\n")
        });
        const remote = await toHashedSnapshot({
            content: bytes("hello\nremote\n")
        });

        await disk.userWrite("note.md", base.content);

        const initial = createEmptySyncState(defaultKey);

        initial.docs.a = {
            path: "note.md",
            observedHash: base.hash,
            baseContent: { version: 1, hash: base.hash }
        };

        const persistence = new MemoryPersistence({ sync: initial });
        const store = await ClientStore.load(persistence);

        const minimalFs = {
            stat: disk.stat.bind(disk),
            read: disk.read.bind(disk),
            listFilesRecursively: disk.listFilesRecursively.bind(disk),
            createDirectory: disk.createDirectory.bind(disk),
            write: disk.write.bind(disk),
            rename: disk.rename.bind(disk),
            deleteFile: disk.deleteFile.bind(disk),
            removeEmptyDirectory: disk.removeEmptyDirectory.bind(disk)
        };

        const target = store.cloneSync();
        assert.ok(target.docs.a);

        target.docs.a.baseContent = { version: 2, hash: remote.hash };

        const apply = async (): Promise<ReadonlySet<string>> =>
            applyFilePlan(
                minimalFs,
                store,
                target,
                new Map([
                    [
                        "a",
                        async (): Promise<DownloadPlan> => ({
                            write: {
                                expected: base,
                                replacement: remote,
                                mergeableText: true
                            },
                            baseVersion: 2,
                            baseContent: { version: 2, hash: remote.hash },
                            observedHash: remote.hash
                        })
                    ]
                ])
            );

        await disk.userWrite("note.md", bytes("new local edit"));

        await assert.rejects(apply(), LocalChangesDuringReconciliation);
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

    it("rejects concurrent edits in Phase 1 before executing deletes or renames", async () => {
        const disk = new MemoryDisk();
        const gone = await toHashedSnapshot({ content: bytes("gone") });
        const oldNote = await toHashedSnapshot({ content: bytes("old") });
        const remoteNote = await toHashedSnapshot({
            content: bytes("remote")
        });

        await disk.userWrite("delete-me.md", gone.content);
        await disk.userWrite("note.md", oldNote.content);

        const initial = createEmptySyncState(defaultKey);
        initial.headEventId = 1;

        initial.docs = {
            del: {
                path: "delete-me.md",
                observedHash: gone.hash
            },
            note: {
                path: "note.md",
                basePath: "note.md",
                baseVersion: 1,
                observedHash: oldNote.hash,
                baseContent: { version: 1, hash: oldNote.hash }
            }
        };

        const persistence = new MemoryPersistence({ sync: initial });
        const store = await ClientStore.load(persistence);

        disk.boundary = async (label): Promise<void> => {
            if (label === "before:write:note.md") {
                await disk.userWrite("note.md", bytes("edited concurrently"));
            }
        };

        const target = store.cloneSync();
        target.headEventId = 2;
        Reflect.deleteProperty(target.docs, "del");

        await assert.rejects(
            applyFilePlan(
                disk,
                store,
                target,
                new Map([
                    [
                        "note",
                        async (): Promise<DownloadPlan> => ({
                            write: {
                                expected: oldNote,
                                replacement: remoteNote,
                                mergeableText: true
                            },
                            baseVersion: 2,
                            baseContent: { version: 2, hash: remoteNote.hash },
                            observedHash: remoteNote.hash
                        })
                    ]
                ])
            ),
            LocalChangesDuringReconciliation
        );

        // The interrupted write must not advance the checkpoint or execute deletes.
        assert.equal(store.state.headEventId, 1);
        assert.equal(store.state.docs.del?.path, "delete-me.md");
        assert.equal(disk.userFiles().has("delete-me.md"), true);
        assert.deepEqual(
            disk.userFiles().get("note.md"),
            bytes("edited concurrently")
        );
    });
});
