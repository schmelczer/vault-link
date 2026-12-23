import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    bytes,
    fileFixture,
    MemoryDisk,
    MemoryPersistence,
    vaultDoc
} from "../test-helpers";
import { ClientStore } from "../../src/persistence/store";
import { createEmptySyncState } from "../../src/persistence/state";
import { getVaultKey } from "../../src/persistence/settings";
import { LocalChangesDuringReconciliation } from "../../src/errors/errors";
import { SyncType } from "../../src/tracing/sync-history";
import { applyFilePlan } from "../../src/file-operations/file-apply";
import { toHashedSnapshot } from "../../src/utils/content-utils";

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

        const target = {
            a: vaultDoc("a", "note.md", 2, "line1\nmiddle\nREMOTE\n")
        };

        // The selection has moved since the local snapshot was planned.
        await disk.write("note.md", {
            content: local.content,
            cursors: [{ id: 10, position: local.content.length }]
        });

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

    it("records a late path collision without modifying the proposed paths", async () => {
        const disk = new MemoryDisk();
        const store = await ClientStore.load(new MemoryPersistence());
        const { context, journal, manifest } = fileFixture(
            disk,
            store,
            { a: vaultDoc("a", "note.md", 1, "remote") },
            { 1: bytes("remote") }
        );
        Object.freeze(manifest.paths);
        await disk.userWrite("note.md", bytes("local"));

        const { changes } = await applyFilePlan(context, journal, manifest);

        const destination = "note (conflict a).md";
        assert.equal(manifest.paths.a, "note.md");
        assert.equal(store.state.docs.a?.path, destination);
        assert.equal(store.state.docs.a.basePath, "note.md");
        assert.equal(changes.get("a")?.relativePath, destination);
        assert.deepEqual(disk.userFiles().get("note.md"), bytes("local"));
        assert.deepEqual(disk.userFiles().get(destination), bytes("remote"));
    });

    it("reports deferred downloads separately and finishes other files", async () => {
        const disk = new MemoryDisk();
        const store = await ClientStore.load(new MemoryPersistence());
        const target = {
            a: vaultDoc("a", "large.md", 1, "large"),
            b: vaultDoc("b", "small.md", 2, "small")
        };

        disk.boundary = (label): void => {
            if (label === "before:write:large.md") {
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

        const { changes, deferred } = await applyFilePlan(
            context,
            journal,
            manifest
        );

        assert.deepEqual(
            [...changes.values()],
            [{ type: SyncType.CREATE, relativePath: "small.md" }]
        );
        assert.deepEqual([...deferred], [["a", "large.md"]]);
        assert.equal(store.state.inFlight, undefined);
        assert.equal(store.state.docs.a?.observedHash, undefined);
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
                a: vaultDoc("a", "one.md", 1, "one"),
                b: vaultDoc("b", "two.md", 2, "two")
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

    it("uses the guarded write when fs.atomicUpdateText is omitted", async () => {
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
            writeIfUnchanged: disk.writeIfUnchanged.bind(disk),
            rename: disk.rename.bind(disk),
            deleteIfUnchanged: disk.deleteIfUnchanged.bind(disk),
            removeEmptyDirectory: disk.removeEmptyDirectory.bind(disk)
        };

        const target = { a: vaultDoc("a", "note.md", 2, "hello\nremote\n") };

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

        const target = { note: vaultDoc("note", "note.md", 2, "remote") };

        const { context, journal, manifest } = fileFixture(
            disk,
            store,
            target,
            { 2: remoteNote.content }
        );

        await assert.rejects(
            applyFilePlan(context, journal, manifest),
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
