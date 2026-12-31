import { testId } from "../../sync-client/test/values";
import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDB } from "idb";
import {
    type StoredClient,
    parseRelativePath,
    parseStateTag
} from "sync-client";
import { Vault, type Schema } from "../src/storage";

const base: NonNullable<StoredClient["sync"]> = {
    vaultKey: "workspace",
    docs: {
        [testId("a")]: { path: parseRelativePath("A.md") },
        [testId("b")]: { path: parseRelativePath("B.md") }
    },
    remoteDocs: {},
    inFlight: { [testId("b")]: { kind: "delete" } },
    pendingStateTag: parseStateTag("1:first")
};

test("the first save commits the header and all rows atomically", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    const { persistence } = vault;
    const sync = structuredClone(base);
    const ids = new Set([testId("a")]);
    sync.docs[testId("a")] = { path: parseRelativePath("new.md") };

    assert.equal((await persistence.load())?.sync, undefined);

    const invalid = structuredClone(sync);
    Object.assign(invalid.docs[testId("b")] ?? {}, {
        uncloneable: () => undefined
    });

    await assert.rejects(persistence.save({ sync: invalid }, ids), /clone/iu);
    assert.equal((await persistence.load())?.sync, undefined);

    await persistence.save({ sync }, ids);
    await vault.close();

    const reopened = await Vault.open(name);
    t.after(async () => reopened.close());

    assert.deepEqual((await reopened.persistence.load())?.sync, sync);

    const db = await openDB<Schema>(name);
    t.after(() => {
        db.close();
    });

    assert.equal(await db.count("syncRows"), 2);
    assert.deepEqual(await db.get("client", "metadata"), {
        checkpoint: {
            vaultKey: "workspace",
            pendingStateTag: "1:first",
            counts: { docs: 2, remoteDocs: 0, inFlight: 1 }
        }
    });
});

test("a commit updates only changed rows and replaces cleared operations and headers", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    t.after(async () => vault.close());
    const { persistence } = vault;
    const sync = structuredClone(base);

    for (let i = 0; i < 1000; i++) {
        sync.docs[testId(String(i))] = { path: parseRelativePath(i + ".md") };
    }

    await persistence.save({ sync });

    const puts = t.mock.method(IDBObjectStore.prototype, "put");
    const clears = t.mock.method(IDBObjectStore.prototype, "clear");
    const deletes = t.mock.method(IDBObjectStore.prototype, "delete");
    Reflect.deleteProperty(sync.docs, testId("a"));
    delete sync.pendingStateTag;
    delete sync.inFlight;
    sync.docs[testId("b")] = { path: parseRelativePath("moved.md") };

    await persistence.save({ sync }, new Set([testId("a"), testId("b")]));

    assert.equal(puts.mock.callCount(), 2);
    assert.equal(clears.mock.callCount(), 0);
    assert.equal(deletes.mock.callCount(), 1);
    assert.deepEqual((await persistence.load())?.sync, sync);

    await persistence.save({ sync: base });

    assert.deepEqual((await persistence.load())?.sync, base);
});

test("an unsupported checkpoint survives reads and attempted saves", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    t.after(async () => vault.close());

    const db = await openDB(name);
    t.after(() => {
        db.close();
    });

    const stored = { settings: { vaultName: "notes" }, sync: base };
    await db.put("client", stored, "metadata");

    await assert.rejects(
        vault.persistence.load(),
        /Unsupported sync checkpoint/u
    );
    await assert.rejects(
        vault.persistence.save({ sync: base }),
        /Unsupported sync checkpoint/u
    );

    assert.deepEqual(await db.get("client", "metadata"), stored);
    assert.equal(await db.count("syncRows"), 0);
});
