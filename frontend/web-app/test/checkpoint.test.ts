import { testHash, testId } from "../../sync-client/test/values";
import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDB } from "idb";
import type { StoredClient } from "sync-client/persistence";
import {
    parseVaultUpdateId,
    parseRelativePath,
    parseStateTag
} from "sync-client/host";
import { Vault, type Schema } from "../src/storage";

const base: NonNullable<StoredClient["sync"]> = {
    vaultKey: "workspace",
    docs: {
        [testId("a")]: { kind: "reserved", path: parseRelativePath("A.md") },
        [testId("b")]: { kind: "reserved", path: parseRelativePath("B.md") }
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
    sync.docs[testId("a")] = {
        kind: "reserved",
        path: parseRelativePath("new.md")
    };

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
        sync.docs[testId(String(i))] = {
            kind: "reserved",
            path: parseRelativePath(i + ".md")
        };
    }

    await persistence.save({ sync });

    const puts = t.mock.method(IDBObjectStore.prototype, "put");
    const clears = t.mock.method(IDBObjectStore.prototype, "clear");
    const deletes = t.mock.method(IDBObjectStore.prototype, "delete");
    Reflect.deleteProperty(sync.docs, testId("a"));
    delete sync.pendingStateTag;
    delete sync.inFlight;
    sync.docs[testId("b")] = {
        kind: "reserved",
        path: parseRelativePath("moved.md")
    };

    await persistence.save({ sync }, new Set([testId("a"), testId("b")]));

    assert.equal(puts.mock.callCount(), 2);
    assert.equal(clears.mock.callCount(), 0);
    assert.equal(deletes.mock.callCount(), 1);
    assert.deepEqual((await persistence.load())?.sync, sync);

    await persistence.save({ sync: base });

    assert.deepEqual((await persistence.load())?.sync, base);
});

test("a retry after an aborted delta rebuilds the index and replaces all rows", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    t.after(async () => vault.close());
    const { persistence } = vault;
    await persistence.save({ sync: base });

    const a = testId("a");
    const b = testId("b");
    const invalid = structuredClone(base);
    Reflect.deleteProperty(invalid.docs, a);
    Object.assign(invalid.docs[b] ?? {}, { uncloneable: () => undefined });

    await assert.rejects(
        persistence.save({ sync: invalid }, new Set([a, b])),
        /clone/iu
    );

    const retry = structuredClone(base);
    retry.docs[a] = { kind: "reserved", path: parseRelativePath("renamed.md") };
    delete retry.inFlight;

    await persistence.save({ sync: retry }, new Set([b]));

    assert.deepEqual((await persistence.load())?.sync, retry);
});

test("IndexedDB count mismatches preserve local evidence and refetch an incomplete remote cache", async (t) => {
    const id = testId("b");
    const version = parseVaultUpdateId(1);
    const stateTag = parseStateTag("1:ready");
    const sync = {
        ...base,
        stateTag,
        headEventId: version,
        remoteDocs: {
            [id]: {
                path: parseRelativePath("B.md"),
                contentHash: testHash("text"),
                contentSize: 4,
                contentVersion: version,
                version,
                userId: "u"
            }
        }
    };
    delete sync.pendingStateTag;

    for (const field of ["doc", "remote", "operation"]) {
        const name = crypto.randomUUID();
        const vault = await Vault.open(name);
        t.after(async () => vault.close());
        const db = await openDB<Schema>(name);
        t.after(() => {
            db.close();
        });
        const { persistence } = vault;
        await persistence.save({ sync });
        const row = await db.get("syncRows", id);
        assert.ok(row);

        Reflect.deleteProperty(row, field);
        await db.put("syncRows", row);

        if (field === "remote") {
            assert.deepEqual((await persistence.load())?.sync, {
                ...sync,
                remoteDocs: {},
                pendingStateTag: stateTag
            });
        } else {
            await assert.rejects(persistence.load(), /Incomplete local/u);
            await assert.rejects(
                persistence.save({ sync: base }),
                /Incomplete local/u
            );
            assert.deepEqual(await db.get("syncRows", id), row);
        }
    }
});

test("IndexedDB rejects invalid header fields and missing counts before saving", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    t.after(async () => vault.close());
    const db = await openDB(name);
    t.after(() => {
        db.close();
    });
    const { persistence } = vault;

    for (const checkpoint of [
        { vaultKey: "workspace" },
        {
            vaultKey: "workspace",
            counts: { docs: 0, remoteDocs: 0, inFlight: 0 },
            headEventId: 2,
            stateTag: "1:other"
        }
    ]) {
        await db.put("client", { checkpoint }, "metadata");

        await assert.rejects(persistence.load(), /checkpoint/u);
        await assert.rejects(persistence.save({ sync: base }), /checkpoint/u);
        assert.deepEqual(await db.get("client", "metadata"), { checkpoint });
    }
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
