import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryPersistence } from "../test-helpers";
import { SyncJournal } from "../../src/persistence/journal";
import { ClientStore } from "../../src/persistence/store";
import {
    createEmptySyncState,
    hasPendingOperations
} from "../../src/persistence/state";
import { getVaultKey } from "../../src/persistence/settings";

describe("ClientStore", () => {
    it("prunes dead documents and empty inFlight objects on commit", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const journal = new SyncJournal(store);

        journal.setDoc("dead", { baseContent: { version: 1, hash: "h1" } });
        journal.setDoc("live", { path: "live.md", observedHash: "h2" });
        journal.setOperation("dead", { kind: "delete" });
        journal.setOperation("dead", undefined);

        await journal.commit();

        assert.equal(store.state.docs.dead, undefined);
        assert.equal(store.state.docs.live?.path, "live.md");
        assert.equal(store.state.inFlight, undefined);
        assert.equal(hasPendingOperations(store.state.inFlight), false);
    });

    it("receipt commits preserve prior snapshots and isolate subsequent draft edits", async () => {
        const store = await ClientStore.load(new MemoryPersistence());
        const journal = new SyncJournal(store);
        journal.setDoc("keep", { path: "keep.md" });
        journal.setDoc("edit", { path: "edit.md" });

        await journal.commit();

        const initial = store.state;
        assert.equal(store.documentCount, 2);

        journal.setOperation("edit", {
            kind: "upload",
            baseStateTag: "0:empty",
            requestId: "r",
            path: "edit.md",
            parentVersion: null
        });

        await journal.commit();

        const pending = store.state;

        assert.equal(pending.docs.keep, initial.docs.keep);
        assert.equal(initial.inFlight, undefined);

        journal.setOperation("edit", undefined);
        journal.setDoc("edit", {});
        journal.advance(1, "1:test");

        await journal.commit();

        assert.equal(pending.inFlight?.edit?.kind, "upload");
        assert.equal(pending.inFlight.edit.requestId, "r");
        assert.equal(pending.docs.edit?.path, "edit.md");
        assert.equal(store.state.docs.edit, undefined);
        assert.equal(store.documentCount, 1);
        assert.equal(store.state.inFlight, undefined);
        assert.equal(store.state.headEventId, 1);
    });

    it("saves only touched IDs, isolates row inputs and skips an idle commit", async () => {
        const batches: string[][] = [];
        const sync = createEmptySyncState(getVaultKey(undefined));
        sync.headEventId = 0;
        sync.stateTag = "0:empty";

        const store = await ClientStore.load({
            load: async () => ({ sync }),
            save: async (_data, ids) => {
                assert(ids);
                batches.push([...ids]);
            }
        });
        const journal = new SyncJournal(store);
        const baseContent = { version: 1, hash: "original" };

        journal.setDoc("a", { path: "a.md", baseContent });
        journal.setOperation("a", { kind: "delete" });
        await journal.commit();
        const committed = store.state;

        baseContent.hash = "modified";
        await journal.commit();

        assert.equal(store.state, committed);
        assert.equal(committed.docs.a?.baseContent?.hash, "original");
        assert.deepEqual(batches, [["a"]]);
    });

    it("replaces the checkpoint and path index on the first successful commit after reset", async (context) => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const journal = new SyncJournal(store);
        journal.setDoc("old", { path: "old.md" });
        journal.advance(1, "1:old");
        await journal.commit();

        const save = context.mock.method(store, "saveSync");
        persistence.boundary = (): never => {
            throw new Error("storage full");
        };

        journal.reset();
        await assert.rejects(journal.commit(), /storage full/u);

        assert.equal(store.findDocumentId("old.md"), "old");

        persistence.boundary = (): void => undefined;
        await journal.commit();

        assert.equal(store.documentCount, 0);
        assert.equal(store.findDocumentId("old.md"), undefined);
        assert.deepEqual(persistence.snapshot().sync?.docs, {});

        journal.setDoc("new", { path: "new.md" });
        await journal.commit();

        assert.deepEqual(
            save.mock.calls.map(({ arguments: [, ids] }) => ids),
            [undefined, undefined, new Set(["new"])]
        );
    });

    it("leaves the path index and snapshot untouched when a swap fails to save", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const journal = new SyncJournal(store);
        journal.setDoc("a", { path: "a" });
        journal.setDoc("b", { path: "b" });
        await journal.commit();

        const committed = store.state;
        persistence.boundary = (): never => {
            throw new Error("storage full");
        };

        journal.setDoc("a", { path: "b" });
        journal.setDoc("b", { path: "a" });

        await assert.rejects(journal.commit(), /storage full/u);

        assert.equal(store.state, committed);
        assert.equal(store.findDocumentId("a"), "a");
        assert.equal(store.findDocumentId("b"), "b");

        persistence.boundary = (): void => undefined;
        await journal.commit();

        assert.equal(store.findDocumentId("a"), "b");
        assert.equal(store.findDocumentId("b"), "a");
        assert.equal(persistence.snapshot().sync?.docs.a?.path, "b");
    });

    it("never commits two owners for one path, including incremental saves", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const journal = new SyncJournal(store);

        journal.setDoc("first", { path: "x", observedHash: "h" });
        await journal.commit();

        journal.setDoc("second", { path: "x" });
        await assert.rejects(journal.commit(), /Multiple documents/u);

        journal.reset();
        journal.setDoc("first", { path: "x" });
        journal.setDoc("second", { path: "x" });

        await assert.rejects(journal.commit(), /Multiple documents/u);

        assert.equal(store.findDocumentId("x"), "first");
        assert.equal(store.documentCount, 1);
        assert.equal(persistence.snapshot().sync?.docs.second, undefined);
    });

    it("persists settings and empty-store vaultKey binding atomically, and rejects switching once non-empty", async () => {
        let saveCount = 0;
        const persistence = new MemoryPersistence();

        persistence.boundary = (label): void => {
            if (label === "before:save") {
                saveCount++;
            }
        };

        const store = await ClientStore.load(persistence);

        const nextSettings = {
            remoteUri: "https://example.com",
            token: "tok",
            vaultName: "notes",
            isSyncEnabled: true
        };

        await store.saveSettings({ ...store.settings, ...nextSettings });

        const expectedKey = getVaultKey(nextSettings);

        assert.equal(saveCount, 1);
        assert.equal(store.state.vaultKey, expectedKey);
        assert.equal(persistence.snapshot().sync?.vaultKey, expectedKey);
        assert.equal(persistence.snapshot().settings?.vaultName, "notes");

        const journal = new SyncJournal(store);
        journal.advance(1, "1:test");

        await journal.commit();

        await assert.rejects(
            store.saveSettings({ ...store.settings, vaultName: "other-vault" }),
            /Incompatible vault identity/
        );
    });
});
