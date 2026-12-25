import assert from "node:assert/strict";
import { test } from "node:test";
import {
    bytes,
    fileFixture,
    MemoryDisk,
    MemoryPersistence,
    vaultDoc
} from "../test-helpers";
import { ClientStore } from "../../src/persistence/store";
import { createEmptySyncState } from "../../src/persistence/state";
import { getVaultKey } from "../../src/persistence/settings";
import { hash } from "../../src/utils/content-utils";
import { SyncType } from "../../src/tracing/sync-history";
import { resolveDestination } from "../../src/file-operations/file-paths";
import { applyFilePlan } from "../../src/file-operations/file-apply";

test("a path swap uses a conflict path only as a temporary destination", async () => {
    const disk = new MemoryDisk();
    await disk.userWrite("a.md", bytes("A"));
    await disk.userWrite("b.md", bytes("B"));

    const initial = createEmptySyncState(getVaultKey(undefined));
    const hashA = await hash(bytes("A"));
    const hashB = await hash(bytes("B"));

    initial.docs = {
        a: {
            path: "a.md",
            observedHash: hashA,
            baseContent: { version: 1, hash: hashA }
        },
        b: {
            path: "b.md",
            observedHash: hashB,
            baseContent: { version: 2, hash: hashB }
        }
    };

    const persistence = new MemoryPersistence({ sync: initial });
    const store = await ClientStore.load(persistence);
    const renames: string[] = [];

    disk.boundary = (label): void => {
        if (label.startsWith("visible:rename:")) {
            renames.push(label.slice("visible:rename:".length));
        }
    };

    const { context, journal, manifest } = fileFixture(disk, store, {
        a: vaultDoc("a", "b.md", 3, "A", 1),
        b: vaultDoc("b", "a.md", 4, "B", 2)
    });

    const { changes } = await applyFilePlan(context, journal, manifest);

    assert.equal(changes.size, 2);
    assert.deepEqual(changes.get("b"), {
        type: SyncType.MOVE,
        movedFrom: "b.md",
        relativePath: "a.md"
    });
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

test("a case-only remote move retains its spelling when the source occupies the destination", async (t) => {
    const disk = new MemoryDisk();
    await disk.userWrite("note.md", bytes("edited"));

    const stat = disk.stat.bind(disk);

    t.mock.method(
        disk,
        "stat",
        async (path: string) =>
            (await stat(path)) ??
            (path === "Note.md" ? stat("note.md") : undefined)
    );

    const initial = createEmptySyncState(getVaultKey(undefined));

    initial.docs.one = {
        path: "note.md",
        baseContent: { version: 1, hash: await hash(bytes("original")) },
        observedHash: await hash(bytes("edited"))
    };

    const store = await ClientStore.load(
        new MemoryPersistence({ sync: initial })
    );
    const { context, journal, manifest } = fileFixture(disk, store, {
        one: vaultDoc("one", "Note.md", 2, "original", 1)
    });

    await applyFilePlan(context, journal, manifest);

    assert.deepEqual(disk.userFiles(), new Map([["Note.md", bytes("edited")]]));
    assert.equal(store.state.docs.one?.path, "Note.md");
});

test("a destination collision is checked only once before trying alternatives", async () => {
    const disk = new MemoryDisk();
    const target = { a: "a.md", b: "a (conflict a).md" };
    await disk.userWrite("a.md", bytes("occupied"));
    const probes: string[] = [];

    disk.boundary = (label): void => {
        probes.push(label);
    };

    const { path } = await resolveDestination(disk, target, "a", "a.md");

    assert.equal(path, "a (conflict a) (1).md");
    assert.deepEqual(probes, ["read:stat:a.md", "read:stat:" + path]);
});

test("only the selected destination can change the casing of empty folders", async () => {
    const folders = ["Notes", "Notes/Empty"];
    const files: string[] = [];
    const disk = Object.assign(new MemoryDisk(), {
        listPortablePaths: async () => ({ files, folders }),
        renameIfUnchanged: async () => assert.fail("Unexpected rename")
    });

    const incoming = await resolveDestination(disk, {}, "a", "notes/A.md");
    const blocked = await resolveDestination(disk, {}, "b", "notes/Empty");

    const changes = { add: ["notes", "notes/Empty"], remove: folders };
    assert.deepEqual(incoming, { path: "notes/A.md", folders: changes });
    assert.deepEqual(blocked, {
        path: "notes/Empty (conflict b)",
        folders: changes
    });

    files.push("Notes/Other.md");

    const occupied = await resolveDestination(disk, {}, "c", "notes/C.md");

    assert.deepEqual(occupied, { path: "notes (conflict c)/C.md" });
});
