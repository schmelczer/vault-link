import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Vault, type UndoAction } from "../src/storage";
import { present } from "./vault-helpers";

test("a rejected write leaves the queue usable and emits no change", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const changes: string[] = [];

    vault.onChange = (batch): void => {
        changes.push(...batch.map((change) => change.path));
    };

    const first = vault.create("First.md", new Blob(["original"]));
    const conflict = vault.create("First.md", new Blob(["replacement"]));
    const last = vault.create("Last.md", new Blob());

    const [entry] = await Promise.all([
        first,
        assert.rejects(conflict, /already exists/u),
        last
    ]);

    assert.deepEqual(changes, ["First.md", "Last.md"]);
    assert.equal((await vault.snapshot(entry.id))?.text, "original");

    await vault.close();
});

test("undo checks folder contents after earlier queued writes", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const actions: UndoAction[] = [];

    vault.onUndo = (action): void => {
        actions.push(action);
    };

    await vault.createFolder("Trips/Plans");

    const undo = present(actions[0]);
    const write = vault.create("Trips/Plans/Day.md", new Blob());
    const reversal = undo.run();

    await assert.rejects(reversal, /folder changed/u);
    assert.equal(vault.entryAtPath("Trips/Plans/Day.md")?.id, (await write).id);
    assert.deepEqual(vault.folders, ["Trips", "Trips/Plans"]);

    await vault.close();
});
