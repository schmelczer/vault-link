/* eslint-disable @typescript-eslint/no-unsafe-type-assertion */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryDisk, MemoryPersistence } from "../../../test-support/storage";
import { ClientStore, createEmptySyncState } from "../../src/persistence/store";
import type { ServerConfig } from "../../src/services/server-config";
import { LocalChangesDuringReconciliation } from "../../src/errors/errors";
import { applyFilePlan } from "../../src/file-operations/file-apply";
import { toHashedSnapshot } from "../../src/snapshot";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("applyFilePlan", () => {
    it("persists pendingMerge only for true conflicting 3-way text merges and commits cleanly", async () => {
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

        const initial = createEmptySyncState("test");
        initial.cursor = 1;
        initial.docs.a = {
            path: "note.md",
            basePath: "note.md",
            observedHash: local.hash,
            baseContent: { version: 1, hash: base.hash }
        };
        const persistence = new MemoryPersistence({ sync: initial });
        const store = await ClientStore.load(persistence, () => "test");

        const savedPendingMerges: boolean[] = [];
        persistence.boundary = (label): void => {
            if (label === "durable:save") {
                savedPendingMerges.push(
                    persistence.snapshot().sync?.docs.a?.pendingMerge !==
                        undefined
                );
            }
        };

        const target = store.cloneSync();
        target.cursor = 2;
        assert.ok(target.docs.a);
        target.docs.a.baseContent = { version: 2, hash: remote.hash };

        await applyFilePlan(
            {
                fs: disk,
                store,
                isProtectedFile: () => false,
                serverConfig: {
                    getConfig: async () => ({
                        mergeableFileExtensions: ["md"]
                    })
                } as unknown as ServerConfig
            },
            {
                target,
                writes: {
                    a: {
                        expected: local,
                        replacement: merged,
                        reconciliation: { base, remote }
                    }
                },
                assertRevision: () => undefined
            }
        );

        assert.equal(savedPendingMerges[0], true);
        assert.equal(savedPendingMerges.at(-1), false);
        assert.equal(store.state.docs.a?.pendingMerge, undefined);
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
        const initial = createEmptySyncState("test");
        initial.docs.a = {
            path: "note.md",
            observedHash: base.hash,
            baseContent: { version: 1, hash: base.hash }
        };
        const persistence = new MemoryPersistence({ sync: initial });
        const store = await ClientStore.load(persistence, () => "test");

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
        await applyFilePlan(
            {
                fs: minimalFs,
                store,
                isProtectedFile: () => false,
                serverConfig: {
                    getConfig: async () => ({
                        mergeableFileExtensions: ["md"]
                    })
                } as unknown as ServerConfig
            },
            {
                target,
                writes: {
                    a: {
                        expected: base,
                        replacement: remote,
                        reconciliation: { base, remote }
                    }
                },
                assertRevision: () => undefined
            }
        );

        assert.equal(
            new TextDecoder().decode(disk.userFiles().get("note.md")),
            "hello\nremote\n"
        );
    });

    it("commits completed mutations with the old cursor when interrupted by local edits", async () => {
        const disk = new MemoryDisk();
        const gone = await toHashedSnapshot({ content: bytes("gone") });
        const added = await toHashedSnapshot({ content: bytes("created") });
        await disk.userWrite("delete-me.md", gone.content);
        const initial = createEmptySyncState("test");
        initial.cursor = 1;
        initial.docs = {
            del: {
                path: "delete-me.md",
                observedHash: gone.hash
            },
            add: {
                path: "new.md",
                basePath: "new.md"
            }
        };
        const persistence = new MemoryPersistence({ sync: initial });
        const store = await ClientStore.load(persistence, () => "test");

        let interrupted = false;
        disk.boundary = (label): void => {
            if (label === "durable:unlink:delete-me.md") {
                interrupted = true;
            }
        };

        const target = store.cloneSync();
        target.cursor = 2;
        Reflect.deleteProperty(target.docs, "del");
        await assert.rejects(
            applyFilePlan(
                {
                    fs: disk,
                    store,
                    isProtectedFile: () => false,
                    serverConfig: {
                        getConfig: async () => ({
                            mergeableFileExtensions: ["md"]
                        })
                    } as unknown as ServerConfig
                },
                {
                    target,
                    writes: {
                        add: {
                            replacement: added
                        }
                    },
                    assertRevision: () => {
                        if (interrupted) {
                            throw new LocalChangesDuringReconciliation();
                        }
                    }
                }
            ),
            LocalChangesDuringReconciliation
        );

        assert.equal(store.state.cursor, 1);
        assert.equal(store.state.docs.del?.path, undefined);
        assert.equal(disk.userFiles().has("delete-me.md"), false);
        assert.equal(disk.userFiles().has("new.md"), false);
    });
});
