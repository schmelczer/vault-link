import { testId } from "../../sync-client/test/values";
import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { SyncClient, SyncError } from "sync-client";
import { contentHash } from "sync-client/host";
import { Vault } from "../src/storage";
import { AdapterFixture } from "../../sync-client/test/adapter-fixture";
import { memoryServer } from "../../sync-client/test/memory-server";
import {
    bytes,
    MemoryWebSocket,
    vaultDoc
} from "../../sync-client/test/test-helpers";

test("an edited download retains its merge base across a failed metadata save and reopen", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    const { persistence } = vault;
    const sync = await AdapterFixture.open(vault, persistence);

    await sync.apply(vaultDoc("note", "a.md", 1, "Hello"), {
        1: bytes("Hello")
    });

    const { save } = persistence;
    persistence.save = async (data): Promise<void> => {
        if (data.sync?.docs[testId("note")]?.baseContent?.version === 2) {
            throw Error("interrupted");
        }

        await save(data);
    };

    await assert.rejects(
        sync.apply(vaultDoc("note", "a.md", 2, "Hello world"), {
            1: bytes("Hello"),
            2: bytes("Hello world")
        }),
        /interrupted/u
    );

    const [note] = vault.files;
    assert.ok(note);

    await vault.edit(note.id, note.revision, "Hello world!");
    await vault.close();

    const reopened = await Vault.open(name);
    t.after(async () => reopened.close());
    const restored = await AdapterFixture.open(reopened, reopened.persistence);

    const docs = await restored.scan();

    assert.equal(docs[testId("note")]?.baseContent?.version, 2);
    assert.equal(
        docs[testId("note")]?.observedHash,
        await contentHash(bytes("Hello world!"))
    );
    assert.deepEqual(Object.keys(docs), [testId("note")]);
});

test("downloaded files, edits and renames clear pending transfers without a rescan", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    t.after(async () => vault.close());
    const sync = await AdapterFixture.open(vault, vault.persistence);

    const uploads: string[] = [];
    sync.onCommit(() => {
        uploads.push(...sync.pending(vault.files).uploads);
    });

    for (const remote of [
        vaultDoc("a", "note.md", 1, "first"),
        vaultDoc("a", "note.md", 2, "second"),
        vaultDoc("a", "renamed.md", 3, "second", 2)
    ]) {
        await sync.apply(remote, {
            1: bytes("first"),
            2: bytes("second")
        });

        assert.deepEqual(sync.pending(vault.files), {
            uploads: [],
            downloads: []
        });
        assert.equal(sync.fingerprint(testId("a")), vault.files[0]?.revision);
    }

    assert.deepEqual(uploads, []);
});

test("sync updates empty folders with incoming moves and downloads", async (t) => {
    const name = crypto.randomUUID();
    const vault = await Vault.open(name);
    t.after(async () => vault.close());
    const sync = await AdapterFixture.open(vault, vault.persistence);

    await vault.createFolder("Notes/Trip/Empty");
    await vault.createFolder("Notes/Other");

    await assert.rejects(
        vault.create("notes/trip/B.md", new Blob()),
        /conflicts/u
    );

    await sync.apply(vaultDoc("a", "Notes/Trip/A.md", 1, "one"), {
        1: bytes("one")
    });

    const note = vault.entryAtPath("Notes/Trip/A.md");
    assert.ok(note);

    await sync.apply(vaultDoc("a", "notes/trip/A.md", 2, "one", 1));

    const reopened = await Vault.open(name);

    assert.deepEqual(reopened.folders, [
        "notes",
        "notes/Other",
        "notes/trip",
        "notes/trip/Empty"
    ]);
    assert.equal(reopened.entry(note.id)?.path, "notes/trip/A.md");

    await reopened.close();

    await sync.apply(vaultDoc("b", "NOTES/Other/B.md", 3, "two"), {
        3: bytes("two")
    });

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
    const sync = await AdapterFixture.open(vault, vault.persistence);
    await vault.createFolder("Notes/Trip/Empty");

    await sync.apply(vaultDoc("a", "notes/trip", 1, "peer"), {
        1: bytes("peer")
    });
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
    const sync = await AdapterFixture.open(vault, vault.persistence);
    await vault.createFolder("Notes/Empty");

    t.mock.method(vault, "createDirectory", async () => {
        await vault.deleteFolder("Notes/Empty");
    });

    await assert.rejects(
        sync.apply(vaultDoc("a", "notes/A.md", 1, "one"), { 1: bytes("one") }),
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
        const transport = memoryServer(undefined, {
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
    const sync = await AdapterFixture.open(vault, vault.persistence);

    const write = vault.writeIfUnchanged.bind(vault);
    t.mock.method(
        vault,
        "writeIfUnchanged",
        async (...args: Parameters<typeof write>) => {
            const committed = await write(...args);

            await write("note.md", args[2].content, {
                content: bytes("local")
            });

            return committed;
        }
    );

    await sync.apply(vaultDoc("a", "note.md", 1, "remote"), {
        1: bytes("remote")
    });

    assert.deepEqual(sync.pending(vault.files).uploads, ["note.md"]);
    assert.notEqual(sync.fingerprint(testId("a")), vault.files[0]?.revision);

    const docs = await sync.scan();

    assert.equal(
        docs[testId("a")]?.observedHash,
        await contentHash(bytes("local"))
    );
});
