import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryPersistence } from "../../../test-support/storage";
import {
    ClientStore,
    createEmptySyncState,
    hasInFlightUploads
} from "../../src/persistence/store";
import { LocalEventType } from "../../src/sync-operations/local-scan";

describe("ClientStore", () => {
    it("blocks subsequent sync commits after an uncertain save until reloaded", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence, () => "vault-a");

        persistence.boundary = (label): void => {
            if (label === "durable:save") {
                throw new Error("interrupted after durable write");
            }
        };

        const first = store.cloneSync();
        first.cursor = 5;
        await assert.rejects(store.commitSync(first), /interrupted/);

        // Must refuse to overwrite until reloaded from durable storage.
        const second = store.cloneSync();
        second.cursor = 6;
        await assert.rejects(store.commitSync(second), /Reload saved state/);

        persistence.boundary = (): void => undefined;
        await store.reloadIfUncertain();
        assert.equal(store.state.cursor, 5);

        const third = store.cloneSync();
        third.cursor = 6;
        await store.commitSync(third);
        assert.equal(store.state.cursor, 6);
    });

    it("retains failed pendingEvents across reload and consumes them atomically", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence, () => "vault-a");

        persistence.boundary = (label): void => {
            if (label === "before:save") {
                throw new Error("disk full");
            }
        };

        await assert.rejects(
            store.appendPendingEvent({
                type: LocalEventType.Create,
                path: "offline.md",
                documentId: "doc-1",
                changeId: "evt-1"
            }),
            /disk full/
        );
        assert.equal(store.hasPendingEvents, true);

        persistence.boundary = (): void => undefined;
        await store.reloadIfUncertain();
        assert.equal(store.state.pendingEvents?.length, 1);
        assert.equal(store.state.pendingEvents[0]?.changeId, "evt-1");

        // Appending another event while committing must preserve unconsumed events.
        await store.appendPendingEvent({
            type: LocalEventType.Delete,
            path: "other.md",
            changeId: "evt-2"
        });
        await store.commitSync(store.cloneSync(), new Set(["evt-1"]));
        assert.deepEqual(
            store.state.pendingEvents.map((event) => event.changeId),
            ["evt-2"]
        );
    });

    it("prunes dead documents and empty inFlight objects on commitSync", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence, () => "vault-a");
        const next = store.cloneSync();
        next.docs.dead = {
            baseContent: { version: 1, hash: "h1" }
        };
        next.docs.live = {
            path: "live.md",
            observedHash: "h2"
        };
        next.inFlight = { content: {} };

        await store.commitSync(next);
        assert.equal(store.state.docs.dead, undefined);
        assert.equal(store.state.docs.live?.path, "live.md");
        assert.equal(store.state.inFlight, undefined);
        assert.equal(hasInFlightUploads(store.state.inFlight), false);
    });

    it("allows binding a new vaultKey when empty, and rejects switching once non-empty", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence, () => "initial");

        await store.bindVault("configured-vault");
        assert.equal(store.state.vaultKey, "configured-vault");

        const populated = createEmptySyncState("configured-vault");
        populated.cursor = 1;
        await store.commitSync(populated);

        await assert.rejects(
            store.bindVault("other-vault"),
            /Incompatible vault identity/
        );
    });
});
