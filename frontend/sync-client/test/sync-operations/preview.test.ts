import assert from "node:assert/strict";
import { test } from "node:test";
import { MERGE_LIMIT } from "../../src/consts";
import { bytes, createClientFixture, vaultDoc } from "../test-helpers";

test("first-sync preview compares only small overlaps and leaves files and settings untouched", async (t) => {
    const large = "x".repeat(MERGE_LIMIT + 1);
    const remote = new Map([
        ["Shared.md", "remote"],
        ["remote.md", "download"],
        ["same.md", "identical"],
        ["picture.png", "remote"],
        ["binary.md", "remote"],
        ["large.md", large],
        ["ignored/note.md", "remote"],
        ["hidden.md", "remote"],
        ["folder/block", "remote"]
    ]);
    const reads: string[] = [];
    const requests: string[] = [];
    const { disk, client, persistence } = await createClientFixture(
        {},
        {
            getVaultSnapshot: async () => ({
                headEventId: remote.size,
                stateTag: "9:tag",
                documents: Array.from(remote, ([path, text], i) =>
                    vaultDoc(String(i), path, i + 1, text)
                )
            }),
            getDocumentVersionContent: async ({
                vaultUpdateId,
                baseStateTag
            }) => {
                assert.equal(baseStateTag, "9:tag");
                const entry = [...remote][vaultUpdateId - 1];
                assert.ok(entry);
                requests.push(entry[0]);

                return bytes(entry[1]);
            },
            observePut: () => assert.fail("Unexpected upload")
        },
        (state) => {
            delete state.stateTag;
            delete state.headEventId;
        }
    );
    t.after(async () => client.destroy());

    for (const [path, text] of Object.entries({
        "local.md": large,
        "shared.md": "local",
        "same.md": "identical",
        "picture.png": "local",
        "binary.md": "nul\0",
        "large.md": large,
        "hidden.md": large + "!",
        "ignored/note.md": "local",
        folder: "block",
        ".vaultlink/private": "skip"
    })) {
        await disk.userWrite(path, bytes(text));
    }

    await client.setSettings({
        isSyncEnabled: false,
        maxFileSizeMB: large.length / 1024 / 1024,
        ignorePatterns: ["ignored/**"]
    });
    const files = disk.userFiles();
    const initial = persistence.snapshot();
    disk.boundary = (label): void => {
        if (label.startsWith("read:snapshot:")) {
            reads.push(label.slice("read:snapshot:".length));
        }
    };

    const result = await client.previewFirstSync({ token: "temporary" });

    assert.deepEqual(result, {
        upload: ["local.md"],
        download: ["folder/block", "remote.md"],
        merge: ["Shared.md"],
        conflict: ["binary.md", "folder", "picture.png"],
        possibleConflict: ["large.md"],
        unchanged: ["same.md"]
    });
    assert.deepEqual(reads.sort(), [
        "binary.md",
        "picture.png",
        "same.md",
        "shared.md"
    ]);
    assert.deepEqual(requests.sort(), [
        "Shared.md",
        "binary.md",
        "picture.png",
        "same.md"
    ]);
    assert.deepEqual(files, disk.userFiles());
    assert.deepEqual(initial, persistence.snapshot());
    assert.equal(client.isVaultBound, false);
    assert.equal(client.isWebSocketConnected, false);
});

test("preview reports a folder conflict without moving ignored children", async (t) => {
    const { disk, client } = await createClientFixture(
        {},
        {
            getVaultSnapshot: async () => ({
                headEventId: 1,
                stateTag: "1:h",
                documents: [vaultDoc("a", "Notes", 1, "remote")]
            })
        },
        (state) => {
            delete state.headEventId;
            delete state.stateTag;
        }
    );
    t.after(async () => client.destroy());
    await client.setSettings({
        isSyncEnabled: false,
        ignorePatterns: ["Notes/private.txt"]
    });
    await disk.userWrite("Notes/private.txt", bytes("private"));

    const result = await client.previewFirstSync({ token: "temporary" });

    assert.deepEqual(result.conflict, ["Notes"]);
    assert.deepEqual(result.upload, []);
    assert.deepEqual(
        disk.userFiles().get("Notes/private.txt"),
        bytes("private")
    );
});

test("preview cancellation stops a read-only local scan", async (t) => {
    const controller = new AbortController();
    const { client, disk } = await createClientFixture({}, {}, (state) => {
        delete state.headEventId;
        delete state.stateTag;
    });
    t.after(async () => client.destroy());

    await client.setSettings({ isSyncEnabled: false });
    await disk.userWrite("one", bytes("one"));
    await disk.userWrite("two", bytes("two"));

    const operations: string[] = [];
    disk.boundary = (operation): void => {
        operations.push(operation);
        if (operation.startsWith("read:stat:")) {
            controller.abort();
        }
    };

    const preview = client.previewFirstSync(
        { token: "temporary" },
        controller.signal
    );

    await assert.rejects(preview, { name: "AbortError" });
    assert.deepEqual(operations, ["read:list:", "read:stat:one"]);
});

test("a previously synced workspace cannot be mistaken for a first sync", async (t) => {
    const { client } = await createClientFixture({});
    t.after(async () => client.destroy());
    await client.setSettings({ isSyncEnabled: false });

    await assert.rejects(client.previewFirstSync(), /before enabling sync/u);
});

test("preview explains protected downloads and portable local renames without writing", async (t) => {
    const { disk, client } = await createClientFixture(
        {},
        {
            getVaultSnapshot: async () => ({
                headEventId: 1,
                stateTag: "1:h",
                documents: [vaultDoc("note", "project/note.md", 1, "peer")]
            })
        },
        (state) => {
            delete state.headEventId;
            delete state.stateTag;
        }
    );
    t.after(async () => client.destroy());

    await disk.userWrite("Project/.DS_Store", bytes("ignored"));
    await disk.userWrite("a:b.txt", bytes("data"));
    await client.setSettings({
        isSyncEnabled: false,
        ignorePatterns: ["**/.DS_Store"]
    });

    const preview = await client.previewFirstSync({ token: "temporary" });

    assert.deepEqual(preview.blocked, ["project/note.md"]);
    assert.deepEqual(preview.download, []);
    assert.deepEqual(preview.conflict, ["a:b.txt"]);
    assert.deepEqual([...(preview.renames ?? [])], [["a:b.txt", "a_b.txt"]]);
    assert.deepEqual(disk.userFiles().get("a:b.txt"), bytes("data"));
});
