import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Vault } from "../src/storage";
import { applyFilePlan } from "../../sync-client/src/file-operations/file-apply";
import { ClientStore } from "../../sync-client/src/persistence/store";
import { SyncJournal } from "../../sync-client/src/persistence/journal";
import { scanLocal } from "../../sync-client/src/sync-operations/local-scan";
import { pendingTransfers } from "../../sync-client/src/sync-operations/pending-transfers";
import { hash } from "../../sync-client/src/utils/content-utils";
import {
    bytes,
    fileFixture,
    vaultDoc
} from "../../sync-client/test/test-helpers";

test("downloaded files, edits and renames clear pending transfers without a rescan", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    t.after(async () => vault.close());
    const store = await ClientStore.load(vault.persistence);

    const uploads: string[] = [];
    store.onSyncStateChanged.add(() => {
        uploads.push(...pendingTransfers(store.state, vault.files).uploads);
    });

    for (const remote of [
        vaultDoc("a", "note.md", 1, "first"),
        vaultDoc("a", "note.md", 2, "second"),
        vaultDoc("a", "renamed.md", 3, "second", 2)
    ]) {
        const { context, journal, manifest } = fileFixture(
            vault,
            store,
            { a: remote },
            {
                1: bytes("first"),
                2: bytes("second")
            }
        );

        await applyFilePlan(context, journal, manifest);

        assert.deepEqual(pendingTransfers(store.state, vault.files), {
            uploads: [],
            downloads: []
        });
        assert.equal(store.state.docs.a?.fingerprint, vault.files[0]?.revision);
    }

    assert.deepEqual(uploads, []);
});

test("a save immediately after publication is still pending and gets scanned", async (t) => {
    const vault = await Vault.open(crypto.randomUUID());
    t.after(async () => vault.close());
    const store = await ClientStore.load(vault.persistence);
    const { context, journal, manifest } = fileFixture(
        vault,
        store,
        {
            a: vaultDoc("a", "note.md", 1, "remote")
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

    assert.deepEqual(pendingTransfers(store.state, vault.files).uploads, [
        "note.md"
    ]);
    assert.notEqual(store.state.docs.a?.fingerprint, vault.files[0]?.revision);

    const next = new SyncJournal(store);
    await scanLocal(vault, next);

    assert.equal(next.state.docs.a?.observedHash, await hash(bytes("local")));
});
