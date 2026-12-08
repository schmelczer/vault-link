import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryPersistence } from "../test-helpers";
import {
    ClientStore,
    getVaultKey,
    hasInFlightUploads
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
        assert.equal(hasInFlightUploads(store.state.inFlight), false);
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
