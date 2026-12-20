import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryPersistence } from "../test-helpers";
import {
    ClientStore,
    getVaultKey,
    hasPendingOperations
} from "../../src/persistence/store";

describe("ClientStore", () => {
    it("prunes dead documents and empty inFlight objects on commitSync", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const next = store.cloneSync();

        next.docs.dead = {
            baseContent: { version: 1, hash: "h1" }
        };
        next.docs.live = {
            path: "live.md",
            observedHash: "h2"
        };

        next.inFlight = {};

        await store.commitSync(next);

        assert.equal(store.state.docs.dead, undefined);
        assert.equal(store.state.docs.live?.path, "live.md");
        assert.equal(store.state.inFlight, undefined);
        assert.equal(hasPendingOperations(store.state.inFlight), false);
    });

    it("receipt commits preserve prior snapshots and isolate subsequent draft edits", async () => {
        const store = await ClientStore.load(new MemoryPersistence());
        const draft = store.cloneSync();
        draft.docs.keep = { path: "keep.md" };
        draft.docs.edit = { path: "edit.md" };

        await store.commitSync(draft);

        const initial = store.state;
        assert.equal(store.documentCount, 2);

        draft.inFlight = {
            edit: {
                kind: "upload",
                baseStateTag: "0:empty",
                requestId: "r",
                path: "edit.md",
                parentVersion: null
            }
        };

        await store.commitSync(draft, new Set(["edit"]));

        const pending = store.state;

        assert.equal(pending.docs.keep, initial.docs.keep);
        assert.equal(initial.inFlight, undefined);

        delete draft.inFlight.edit;
        draft.docs.edit = {};
        draft.headEventId = 1;

        await store.commitSync(draft, new Set(["edit"]));

        assert.equal(pending.inFlight?.edit?.kind, "upload");
        assert.equal(pending.inFlight.edit.requestId, "r");
        assert.equal(pending.docs.edit?.path, "edit.md");
        assert.equal(store.state.docs.edit, undefined);
        assert.equal(store.documentCount, 1);
        assert.equal(store.state.inFlight, undefined);
        assert.equal(store.state.headEventId, 1);
    });

    it("never commits two owners for one path, including incremental saves", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const draft = store.cloneSync();

        draft.docs.first = { path: "x", observedHash: "h" };
        await store.commitSync(draft);

        draft.docs.second = { path: "x" };
        await assert.rejects(store.commitSync(draft), /Multiple documents/u);
        await assert.rejects(
            store.commitSync(draft, new Set(["second"])),
            /Multiple documents/u
        );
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

        await store.saveSettings(nextSettings);

        const expectedKey = getVaultKey(nextSettings);

        assert.equal(saveCount, 1);
        assert.equal(store.state.vaultKey, expectedKey);
        assert.equal(persistence.snapshot().sync?.vaultKey, expectedKey);
        assert.equal(persistence.snapshot().settings?.vaultName, "notes");

        const populated = store.cloneSync();
        populated.headEventId = 1;

        await store.commitSync(populated);

        await assert.rejects(
            store.saveSettings({ vaultName: "other-vault" }),
            /Incompatible vault identity/
        );
    });
});
