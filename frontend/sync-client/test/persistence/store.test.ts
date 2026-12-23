import { SyncChanges } from "../../src/persistence/changes";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryPersistence } from "../test-helpers";
import { ClientStore } from "../../src/persistence/store";
import { hasPendingOperations } from "../../src/persistence/state";
import { getVaultKey } from "../../src/persistence/settings";

describe("ClientStore", () => {
    it("prunes dead documents and empty inFlight objects on commitSync", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const next = new SyncChanges(store.state);

        next.setDoc("dead", { baseContent: { version: 1, hash: "h1" } });
        next.setDoc("live", { path: "live.md", observedHash: "h2" });
        next.setOperation("dead", { kind: "delete" });
        next.setOperation("dead", undefined);

        await store.commitSync(next);

        assert.equal(store.state.docs.dead, undefined);
        assert.equal(store.state.docs.live?.path, "live.md");
        assert.equal(store.state.inFlight, undefined);
        assert.equal(hasPendingOperations(store.state.inFlight), false);
    });

    it("receipt commits preserve prior snapshots and isolate subsequent draft edits", async () => {
        const store = await ClientStore.load(new MemoryPersistence());
        const draft = new SyncChanges(store.state);
        draft.setDoc("keep", { path: "keep.md" });
        draft.setDoc("edit", { path: "edit.md" });

        await store.commitSync(draft);

        const initial = store.state;
        assert.equal(store.documentCount, 2);

        draft.setOperation("edit", {
            kind: "upload",
            baseStateTag: "0:empty",
            requestId: "r",
            path: "edit.md",
            parentVersion: null
        });

        await store.commitSync(draft);

        const pending = store.state;

        assert.equal(pending.docs.keep, initial.docs.keep);
        assert.equal(initial.inFlight, undefined);

        draft.setOperation("edit", undefined);
        draft.setDoc("edit", {});
        draft.advance(1, "1:test");

        await store.commitSync(draft);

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
        const store = await ClientStore.load({
            load: async () => undefined,
            save: async (_data, ids) => {
                assert(ids);
                batches.push([...ids]);
            }
        });
        const changes = new SyncChanges(store.state);
        const baseContent = { version: 1, hash: "original" };

        changes.setDoc("a", { path: "a.md", baseContent });
        changes.setOperation("a", { kind: "delete" });
        await store.commitSync(changes);
        const committed = store.state;

        baseContent.hash = "modified";
        await store.commitSync(changes);

        assert.equal(store.state, committed);
        assert.equal(committed.docs.a?.baseContent?.hash, "original");
        assert.deepEqual(batches, [["a"]]);
    });

    it("leaves the path index and snapshot untouched when a swap fails to save", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const changes = new SyncChanges(store.state);
        changes.setDoc("a", { path: "a" });
        changes.setDoc("b", { path: "b" });
        await store.commitSync(changes);

        const committed = store.state;
        persistence.boundary = (): never => {
            throw new Error("storage full");
        };

        changes.setDoc("a", { path: "b" });
        changes.setDoc("b", { path: "a" });

        await assert.rejects(store.commitSync(changes), /storage full/u);

        assert.equal(store.state, committed);
        assert.equal(store.findDocumentId("a"), "a");
        assert.equal(store.findDocumentId("b"), "b");
    });

    it("never commits two owners for one path, including incremental saves", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const draft = new SyncChanges(store.state);

        draft.setDoc("first", { path: "x", observedHash: "h" });
        await store.commitSync(draft);

        draft.setDoc("second", { path: "x" });
        await assert.rejects(store.commitSync(draft), /Multiple documents/u);
        const replace = new SyncChanges(draft.state, true);

        await assert.rejects(store.commitSync(replace), /Multiple documents/u);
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

        const populated = new SyncChanges(store.state);
        populated.advance(1, "1:test");

        await store.commitSync(populated);

        await assert.rejects(
            store.saveSettings({ ...store.settings, vaultName: "other-vault" }),
            /Incompatible vault identity/
        );
    });
});
