import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryDisk, MemoryPersistence } from "../test-helpers";
import {
    ClientStore,
    createEmptySyncState,
    getVaultKey
} from "../../src/persistence/store";
import { hash } from "../../src/utils/content-utils";
import { applyFilePlan } from "../../src/file-operations/file-apply";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

test("a path swap uses a conflict path only as a temporary destination", async () => {
    const disk = new MemoryDisk();
    await disk.userWrite("a.md", bytes("A"));
    await disk.userWrite("b.md", bytes("B"));
    const initial = createEmptySyncState(getVaultKey(undefined));
    initial.docs = {
        a: { path: "a.md", observedHash: await hash(bytes("A")) },
        b: { path: "b.md", observedHash: await hash(bytes("B")) }
    };
    const persistence = new MemoryPersistence({ sync: initial });
    const store = await ClientStore.load(persistence);
    const renames: string[] = [];
    disk.boundary = (label): void => {
        if (label.startsWith("visible:rename:")) {
            renames.push(label.slice("visible:rename:".length));
        }
    };

    const next = store.cloneSync();
    assert.ok(next.docs.a && next.docs.b);
    next.docs.a.path = "b.md";
    next.docs.b.path = "a.md";
    await applyFilePlan(disk, store, next);

    assert.deepEqual(renames, [
        "b.md->b (conflict b).md",
        "a.md->b.md",
        "b (conflict b).md->a.md"
    ]);
    assert.equal(store.state.docs.a?.path, "b.md");
    assert.equal(store.state.docs.b?.path, "a.md");
    assert.deepEqual(
        disk.userFiles(),
        new Map([
            ["a.md", bytes("B")],
            ["b.md", bytes("A")]
        ])
    );
});
