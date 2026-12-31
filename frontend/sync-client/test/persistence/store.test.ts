import {
    parseRequestId,
    parseRelativePath,
    parseStateTag,
    parseVaultUpdateId
} from "../../src/domain";
import { testId, testHash } from "../values";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryPersistence, vaultDoc } from "../test-helpers";
import { SyncJournal } from "../../src/persistence/journal";
import { ClientStore } from "../../src/persistence/store";
import {
    createEmptySyncState,
    hasPendingOperations
} from "../../src/persistence/state";
import { getVaultKey } from "../../src/persistence/settings";

describe("ClientStore", () => {
    it("rejects noncanonical IDs even when a row only exists in one table", async () => {
        const remote = vaultDoc("note", "note.md", 1, "abc");

        for (const rows of [
            { docs: { note: { path: remote.path } } },
            { remoteDocs: { note: remote } },
            { inFlight: { note: { kind: "delete" } } }
        ]) {
            const sync = Object.assign(
                createEmptySyncState(getVaultKey({})),
                rows
            );
            const persistence = new MemoryPersistence({ sync });

            await assert.rejects(ClientStore.load(persistence), /document ID/u);
        }
    });

    it("rejects invalid pending operations before recovery can access files", async () => {
        const sync = createEmptySyncState(getVaultKey({}));
        sync.inFlight = {
            [testId("note")]: {
                kind: "move",
                requestId: parseRequestId(crypto.randomUUID()),
                from: parseRelativePath("before.md"),
                path: parseRelativePath("after.md"),
                expectedHash: testHash("text"),
                recoverable: true
            }
        };
        const operation = sync.inFlight[testId("note")];
        assert.ok(operation);
        Reflect.set(operation, "from", "../outside");

        await assert.rejects(
            ClientStore.load(new MemoryPersistence({ sync })),
            /Invalid local filename/u
        );
    });

    it("rejects invalid observations before they can release a deletion", async () => {
        const sync = createEmptySyncState(getVaultKey({}));
        const id = testId("pending");

        for (const changeGeneration of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
            sync.docs[id] = { changeGeneration };

            await assert.rejects(
                ClientStore.load(new MemoryPersistence({ sync })),
                /Invalid local change generation/u
            );
        }

        sync.docs[id] = { oversized: { path: parseRelativePath("large.bin") } };
        sync.remoteDocs[id] = vaultDoc(id, "tracked.md", 1, "bytes");

        await assert.rejects(
            ClientStore.load(new MemoryPersistence({ sync })),
            /Invalid size exclusion/u
        );
    });

    it("rejects cached server metadata without a content hash", async () => {
        const sync = createEmptySyncState(getVaultKey({}));
        const remote = vaultDoc("note", "note.md", 1, "abc");
        Reflect.deleteProperty(remote, "contentHash");
        sync.remoteDocs[testId("note")] = remote;

        await assert.rejects(
            ClientStore.load(new MemoryPersistence({ sync })),
            /content hash/u
        );
    });

    it("prunes dead documents and empty inFlight objects on commit", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const journal = new SyncJournal(store);

        journal.setDoc(testId("dead"), {
            baseContent: {
                version: parseVaultUpdateId(1),
                hash: testHash("h1")
            }
        });
        journal.setDoc(testId("live"), {
            path: parseRelativePath("live.md"),
            observedHash: testHash("h2")
        });
        journal.setOperation(testId("dead"), { kind: "delete" });
        journal.setOperation(testId("dead"), undefined);

        await journal.commit();

        assert.equal(store.state.docs[testId("dead")], undefined);
        assert.equal(store.state.docs[testId("live")]?.path, "live.md");
        assert.equal(store.state.inFlight, undefined);
        assert.equal(hasPendingOperations(store.state.inFlight), false);
    });

    it("receipt commits preserve prior snapshots and isolate subsequent draft edits", async () => {
        const store = await ClientStore.load(new MemoryPersistence());
        const journal = new SyncJournal(store);
        journal.setDoc(testId("keep"), { path: parseRelativePath("keep.md") });
        journal.setDoc(testId("edit"), { path: parseRelativePath("edit.md") });

        await journal.commit();

        const initial = store.state;
        assert.equal(store.documentCount, 2);

        const requestId = parseRequestId(crypto.randomUUID());

        journal.setOperation(testId("edit"), {
            kind: "upload",
            baseStateTag: parseStateTag("0:empty"),
            requestId,
            path: parseRelativePath("edit.md"),
            parentVersion: null
        });

        await journal.commit();

        const pending = store.state;

        assert.equal(
            pending.docs[testId("keep")],
            initial.docs[testId("keep")]
        );
        assert.equal(initial.inFlight, undefined);

        journal.setOperation(testId("edit"), undefined);
        journal.setDoc(testId("edit"), {});
        journal.advance(parseVaultUpdateId(1), parseStateTag("1:test"));

        await journal.commit();

        const operation = pending.inFlight?.[testId("edit")];
        assert.equal(operation?.kind, "upload");
        assert.equal(operation.requestId, requestId);
        assert.equal(pending.docs[testId("edit")]?.path, "edit.md");
        assert.equal(store.state.docs[testId("edit")], undefined);
        assert.equal(store.documentCount, 1);
        assert.equal(store.state.inFlight, undefined);
        assert.equal(store.state.headEventId, 1);
    });

    it("isolates large incremental tables across commits, failures and deletions", async () => {
        const sync = createEmptySyncState(getVaultKey(undefined));
        const ids = Array.from({ length: 1024 }, (_, i) => "note-" + i);

        for (const id of ids) {
            sync.docs[testId(id)] = { path: parseRelativePath(id) };
        }

        let fail = false;
        const store = await ClientStore.load({
            load: async () => ({ sync }),
            save: async () => {
                if (fail) {
                    throw new Error("Interrupted save");
                }
            }
        });
        const journal = new SyncJournal(store);
        journal.setDoc(testId("extra"), { path: parseRelativePath("one") });
        await journal.commit();
        const before = store.state;

        journal.setDoc(testId("extra"), { path: parseRelativePath("two") });
        journal.setDoc(testId("note-31"), undefined);
        journal.setDoc(testId("added"), { path: parseRelativePath("three") });
        fail = true;

        await assert.rejects(journal.commit(), /Interrupted save/u);

        assert.equal(store.state, before);
        assert.ok(before.docs[testId("extra")]);
        assert.equal(before.docs[testId("extra")]?.path, "one");
        assert.equal(before.docs[testId("note-31")]?.path, "note-31");
        assert.equal(testId("added") in before.docs, false);

        fail = false;
        await journal.commit();

        const expected = ids
            .filter((id) => id !== "note-31")
            .concat("extra", "added")
            .map(testId);
        assert.deepEqual(Object.keys(store.state.docs), expected);
        assert.equal(store.state.docs[testId("extra")]?.path, "two");
        assert.equal(store.state.docs[testId("note-31")], undefined);
        assert.equal(
            store.state.docs[testId("note-42")],
            before.docs[testId("note-42")]
        );
        assert.equal(before.docs[testId("extra")]?.path, "one");
        assert.equal(store.findDocumentId(parseRelativePath("one")), undefined);
        assert.equal(
            store.findDocumentId(parseRelativePath("three")),
            testId("added")
        );
        assert.equal(
            JSON.stringify(store.state.docs),
            JSON.stringify({ ...store.state.docs })
        );
    });

    it("saves only touched IDs, isolates row inputs and skips an idle commit", async () => {
        const batches: string[][] = [];
        const sync = createEmptySyncState(getVaultKey(undefined));
        sync.headEventId = parseVaultUpdateId(0);
        sync.stateTag = parseStateTag("0:empty");

        const store = await ClientStore.load({
            load: async () => ({ sync }),
            save: async (_data, ids) => {
                assert(ids);
                batches.push([...ids]);
            }
        });
        const journal = new SyncJournal(store);
        const baseContent = {
            version: parseVaultUpdateId(1),
            hash: testHash("original")
        };

        journal.setDoc(testId("a"), {
            path: parseRelativePath("a.md"),
            baseContent
        });
        journal.setOperation(testId("a"), { kind: "delete" });
        await journal.commit();
        const committed = store.state;

        baseContent.hash = testHash("modified");
        await journal.commit();

        assert.equal(store.state, committed);
        assert.equal(
            committed.docs[testId("a")]?.baseContent?.hash,
            testHash("original")
        );
        assert.deepEqual(batches, [[testId("a")]]);
    });

    it("replaces uncertain rows before resuming incremental commits", async () => {
        const batches: (string[] | undefined)[] = [];
        const sync = createEmptySyncState(getVaultKey(undefined));
        sync.headEventId = parseVaultUpdateId(0);
        sync.stateTag = parseStateTag("0:empty");

        const store = await ClientStore.load({
            load: async () => ({ sync }),
            save: async (_data, ids) => {
                batches.push(ids && [...ids]);

                if (batches.length === 1) {
                    throw Error("lost commit acknowledgement");
                }
            }
        });
        const abandoned = new SyncJournal(store);
        abandoned.setDoc(testId("first"), { path: parseRelativePath("a.md") });

        await assert.rejects(abandoned.commit(), /lost commit/u);

        const retry = new SyncJournal(store);
        retry.setDoc(testId("retry"), { path: parseRelativePath("a.md") });
        await retry.commit();

        retry.setDoc(testId("other"), { path: parseRelativePath("b.md") });
        await retry.commit();

        assert.deepEqual(batches, [
            [testId("first")],
            undefined,
            [testId("other")]
        ]);
        assert.equal(
            store.findDocumentId(parseRelativePath("a.md")),
            testId("retry")
        );
    });

    it("replaces the checkpoint and path index on the first successful commit after reset", async (context) => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const journal = new SyncJournal(store);
        journal.setDoc(testId("old"), { path: parseRelativePath("old.md") });
        journal.advance(parseVaultUpdateId(1), parseStateTag("1:old"));
        await journal.commit();

        const save = context.mock.method(store, "saveSync");
        persistence.boundary = (): never => {
            throw new Error("storage full");
        };

        journal.reset();
        await assert.rejects(journal.commit(), /storage full/u);

        assert.equal(
            store.findDocumentId(parseRelativePath("old.md")),
            testId("old")
        );

        persistence.boundary = (): void => undefined;
        await journal.commit();

        assert.equal(store.documentCount, 0);
        assert.equal(
            store.findDocumentId(parseRelativePath("old.md")),
            undefined
        );
        assert.deepEqual(persistence.snapshot().sync?.docs, {});

        journal.setDoc(testId("new"), { path: parseRelativePath("new.md") });
        await journal.commit();

        assert.deepEqual(
            save.mock.calls.map(({ arguments: [, ids] }) => ids),
            [undefined, undefined, new Set([testId("new")])]
        );
    });

    it("leaves the path index and snapshot untouched when a swap fails to save", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const journal = new SyncJournal(store);
        journal.setDoc(testId("a"), { path: parseRelativePath("a") });
        journal.setDoc(testId("b"), { path: parseRelativePath("b") });
        await journal.commit();

        const committed = store.state;
        persistence.boundary = (): never => {
            throw new Error("storage full");
        };

        journal.setDoc(testId("a"), { path: parseRelativePath("b") });
        journal.setDoc(testId("b"), { path: parseRelativePath("a") });

        await assert.rejects(journal.commit(), /storage full/u);

        assert.equal(store.state, committed);
        assert.equal(store.findDocumentId(parseRelativePath("a")), testId("a"));
        assert.equal(store.findDocumentId(parseRelativePath("b")), testId("b"));

        persistence.boundary = (): void => undefined;
        await journal.commit();

        assert.equal(store.findDocumentId(parseRelativePath("a")), testId("b"));
        assert.equal(store.findDocumentId(parseRelativePath("b")), testId("a"));
        assert.equal(persistence.snapshot().sync?.docs[testId("a")]?.path, "b");
    });

    it("never commits two owners for one path, including incremental saves", async () => {
        const persistence = new MemoryPersistence();
        const store = await ClientStore.load(persistence);
        const journal = new SyncJournal(store);

        journal.setDoc(testId("first"), {
            path: parseRelativePath("x"),
            observedHash: testHash("h")
        });
        await journal.commit();

        journal.setDoc(testId("second"), { path: parseRelativePath("x") });
        await assert.rejects(journal.commit(), /Multiple documents/u);

        journal.reset();
        journal.setDoc(testId("first"), { path: parseRelativePath("x") });
        journal.setDoc(testId("second"), { path: parseRelativePath("x") });

        await assert.rejects(journal.commit(), /Multiple documents/u);

        assert.equal(
            store.findDocumentId(parseRelativePath("x")),
            testId("first")
        );
        assert.equal(store.documentCount, 1);
        assert.equal(
            persistence.snapshot().sync?.docs[testId("second")],
            undefined
        );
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
        journal.advance(parseVaultUpdateId(1), parseStateTag("1:test"));

        await journal.commit();

        await assert.rejects(
            store.saveSettings({ ...store.settings, vaultName: "other-vault" }),
            /Incompatible vault identity/
        );
    });
});
