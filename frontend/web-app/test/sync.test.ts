import { testId } from "../../sync-client/test/values";
import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { SyncError } from "sync-client";
import { Vault } from "../src/storage";
import { applyFilePlan } from "../../sync-client/src/file-operations/file-apply";
import { ClientStore } from "../../sync-client/src/persistence/store";
import { SyncJournal } from "../../sync-client/src/persistence/journal";
import { createEmptySyncState } from "../../sync-client/src/persistence/state";
import { SyncClient } from "../../sync-client/src/sync-client";
import { scanLocal } from "../../sync-client/src/sync-operations/local-scan";
import { pendingTransfers } from "../../sync-client/src/sync-operations/pending-transfers";
import { hash } from "../../sync-client/src/utils/content-utils";
import { memoryServer } from "../../sync-client/test/memory-server";
import {
    bytes,
    fileFixture,
    MemoryWebSocket,
    vaultDoc
} from "../../sync-client/test/test-helpers";

test("an edited download retains its merge base across a failed metadata save and reopen", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    const { persistence } = vault;
    const store = await ClientStore.load(persistence);
    const first = fileFixture(
        vault,
        store,
        { [testId("note")]: vaultDoc("note", "a.md", 1, "Hello") },
        { 1: bytes("Hello") }
    );
    await applyFilePlan(first.context, first.journal, first.manifest);

    const second = fileFixture(
        vault,
        store,
        { [testId("note")]: vaultDoc("note", "a.md", 2, "Hello world") },
        { 1: bytes("Hello"), 2: bytes("Hello world") }
    );
    const { save } = persistence;
    persistence.save = async (data): Promise<void> => {
        if (data.sync?.docs[testId("note")]?.baseContent?.version === 2) {
            throw Error("interrupted");
        }

        await save(data);
    };

    await assert.rejects(
        applyFilePlan(second.context, second.journal, second.manifest),
        /interrupted/u
    );

    const [note] = vault.files;
    assert.ok(note);

    await vault.edit(note.id, note.revision, "Hello world!");
    await vault.close();

    const reopened = await Vault.open(name);
    t.after(async () => reopened.close());
    const journal = new SyncJournal(
        await ClientStore.load(reopened.persistence)
    );

    await scanLocal(reopened, journal);

    assert.equal(journal.state.docs[testId("note")]?.baseContent?.version, 2);
    assert.equal(
        journal.state.docs[testId("note")]?.observedHash,
        await hash(bytes("Hello world!"))
    );
    assert.deepEqual(Object.keys(journal.state.docs), [testId("note")]);
});

test("downloaded files, edits and renames clear pending transfers without a rescan", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    t.after(async () => vault.close());
    const store = await ClientStore.load(vault.persistence);

    const uploads: string[] = [];
    store.onSyncStateChanged.add(() => {
        uploads.push(...pendingTransfers(store, vault.files).uploads);
    });

    for (const remote of [
        vaultDoc("a", "note.md", 1, "first"),
        vaultDoc("a", "note.md", 2, "second"),
        vaultDoc("a", "renamed.md", 3, "second", 2)
    ]) {
        const { context, journal, manifest } = fileFixture(
            vault,
            store,
            { [remote.documentId]: remote },
            {
                1: bytes("first"),
                2: bytes("second")
            }
        );

        await applyFilePlan(context, journal, manifest);

        assert.deepEqual(pendingTransfers(store, vault.files), {
            uploads: [],
            downloads: []
        });
        assert.equal(
            store.state.docs[testId("a")]?.fingerprint,
            vault.files[0]?.revision
        );
    }

    assert.deepEqual(uploads, []);
});

test("sync updates empty folders with incoming moves and downloads", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    t.after(async () => vault.close());
    const store = await ClientStore.load(vault.persistence);

    await vault.createFolder("Notes/Trip/Empty");
    await vault.createFolder("Notes/Other");

    await assert.rejects(
        vault.create("notes/trip/B.md", new Blob()),
        /conflicts/u
    );

    const initial = fileFixture(
        vault,
        store,
        { [testId("a")]: vaultDoc("a", "Notes/Trip/A.md", 1, "one") },
        { 1: bytes("one") }
    );

    await applyFilePlan(initial.context, initial.journal, initial.manifest);

    const note = vault.entryAtPath("Notes/Trip/A.md");
    assert.ok(note);

    const move = fileFixture(vault, store, {
        [testId("a")]: vaultDoc("a", "notes/trip/A.md", 2, "one", 1)
    });

    await applyFilePlan(move.context, move.journal, move.manifest);

    const reopened = await Vault.open(name);

    assert.deepEqual(reopened.folders, [
        "notes",
        "notes/Other",
        "notes/trip",
        "notes/trip/Empty"
    ]);
    assert.equal(reopened.entry(note.id)?.path, "notes/trip/A.md");

    await reopened.close();

    const download = fileFixture(
        vault,
        store,
        { [testId("b")]: vaultDoc("b", "NOTES/Other/B.md", 3, "two") },
        { 3: bytes("two") }
    );

    await applyFilePlan(download.context, download.journal, download.manifest);

    const after = await Vault.open(name);
    t.after(async () => after.close());

    assert.deepEqual(after.folders, [
        "NOTES",
        "NOTES/Other",
        "NOTES/trip",
        "NOTES/trip/Empty"
    ]);
    assert.deepEqual(
        (await after.read("NOTES/Other/B.md"))?.content,
        bytes("two")
    );
});

test("an incoming file displaces an entire explicit folder and keeps its parent spelling consistent", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    const store = await ClientStore.load(vault.persistence);
    await vault.createFolder("Notes/Trip/Empty");
    const { context, journal, manifest } = fileFixture(
        vault,
        store,
        { [testId("a")]: vaultDoc("a", "notes/trip", 1, "peer") },
        { 1: bytes("peer") }
    );

    await applyFilePlan(context, journal, manifest);
    await vault.close();

    const reopened = await Vault.open(name);
    t.after(async () => reopened.close());

    assert.deepEqual(reopened.folders, [
        "notes",
        `notes/trip (conflict ${testId("a")})`,
        `notes/trip (conflict ${testId("a")})/Empty`
    ]);
    assert.deepEqual(
        (await reopened.read("notes/trip"))?.content,
        bytes("peer")
    );
});

test("a download cannot recreate a folder deleted after destination selection", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    t.after(async () => vault.close());
    const store = await ClientStore.load(vault.persistence);
    await vault.createFolder("Notes/Empty");

    const { context, journal, manifest } = fileFixture(
        vault,
        store,
        { [testId("a")]: vaultDoc("a", "notes/A.md", 1, "one") },
        { 1: bytes("one") }
    );

    t.mock.method(vault, "createDirectory", async () => {
        await vault.deleteFolder("Notes/Empty");
    });

    await assert.rejects(
        applyFilePlan(context, journal, manifest),
        SyncError.isLocalChange
    );

    assert.deepEqual(vault.folders, ["Notes"]);
    assert.deepEqual(vault.files, []);
});

for (const change of ["delete", "edit"]) {
    test(`a concurrent remote ${change} preserves the local file's identity after upload`, async (t) => {
        const vault = await Vault.open(crypto.randomUUID());
        const path = "file.bin";
        const uploads: string[] = [];

        let snapshot = {
            headEventId: 1,
            stateTag: "1:base",
            documents: [vaultDoc("original", path, 1, "base")]
        };
        const transport = memoryServer(createEmptySyncState("test"), {
            getVaultSnapshot: async () => snapshot,
            getDocumentVersionContent: async ({ vaultUpdateId }) =>
                bytes(vaultUpdateId === 1 ? "base" : "peer"),
            observePut: (id) => {
                uploads.push(id);
            }
        });
        const client = await SyncClient.create({
            fs: vault,
            persistence: vault.persistence,
            webSocket: MemoryWebSocket,
            transport
        });
        t.after(async () => {
            await client.destroy();
            await vault.close();
        });

        await client.setSettings({
            remoteUri: "http://test",
            isSyncEnabled: true
        });
        await client.start();
        const [original] = vault.files;
        assert.ok(original);

        await vault.edit(original.id, original.revision, "mine");
        snapshot = {
            headEventId: 2,
            stateTag: "2:peer",
            documents:
                change === "delete"
                    ? []
                    : [vaultDoc("original", path, 2, "peer")]
        };

        client.requestSync();
        await client.waitUntilFinished();

        const local = vault.entry(original.id);
        assert.ok(local);
        assert.deepEqual(
            (await vault.read(local.path))?.content,
            bytes("mine")
        );

        const synced = client.getSyncedDocument(local.path, local.id);
        assert.ok(synced);
        assert.notEqual(synced.documentId, testId("original"));
        assert.deepEqual(uploads, [synced.documentId]);
        assert.deepEqual(client.getPendingTransfers(vault.files), {
            uploads: [],
            downloads: []
        });
    });
}

test("a save immediately after publication is still pending and gets scanned", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    t.after(async () => vault.close());
    const store = await ClientStore.load(vault.persistence);
    const { context, journal, manifest } = fileFixture(
        vault,
        store,
        {
            [testId("a")]: vaultDoc("a", "note.md", 1, "remote")
        },
        { 1: bytes("remote") }
    );

    const write = vault.writeIfUnchanged.bind(vault);
    t.mock.method(
        vault,
        "writeIfUnchanged",
        async (...args: Parameters<typeof write>) => {
            const committed = await write(...args);

            await vault.write("note.md", { content: bytes("local") });

            return committed;
        }
    );

    await applyFilePlan(context, journal, manifest);

    assert.deepEqual(pendingTransfers(store, vault.files).uploads, ["note.md"]);
    assert.notEqual(
        store.state.docs[testId("a")]?.fingerprint,
        vault.files[0]?.revision
    );

    const next = new SyncJournal(store);
    await scanLocal(vault, next);

    assert.equal(
        next.state.docs[testId("a")]?.observedHash,
        await hash(bytes("local"))
    );
});
