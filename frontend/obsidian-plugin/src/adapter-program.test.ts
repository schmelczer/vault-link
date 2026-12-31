import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystemOperations } from "sync-client/node";
import {
    adapterSeeds,
    compareAdapter
} from "../../sync-client/test/adapter-program";
import { bytes, MemoryPersistence } from "../../sync-client/test/test-helpers";
import {
    ObsidianFileSystemOperations,
    type OpenNote
} from "./obsidian-file-system";

for (const seed of adapterSeeds) {
    test(`unsaved Obsidian text agrees with a disk edit across interrupted merges (seed ${seed})`, async (t) => {
        const root = await mkdtemp(join(tmpdir(), "vaultlink-editor-program-"));
        t.after(async () => rm(root, { recursive: true, force: true }));

        const disk = new NodeFileSystemOperations(root);
        let buffer = "";
        let open = false;
        const note: OpenNote = {
            editor: {
                getValue: () => buffer,
                listSelections: () => [],
                setSelections: () => undefined,
                setValue: (value) => {
                    buffer = value;
                }
            },
            save: async () =>
                disk.write("entry.md", { content: bytes(buffer) }),
            rename: async () => {
                throw Error("unexpected rename");
            }
        };
        const fs = ObsidianFileSystemOperations.create(disk, (path) =>
            open && path === "entry.md" ? note : undefined
        );

        await compareAdapter(
            {
                fs,
                persistence: new MemoryPersistence(),
                edit: async (path, text) => {
                    buffer = text;
                    open = true;

                    assert.notEqual(
                        new TextDecoder().decode(
                            (await disk.read(path))?.content
                        ),
                        buffer
                    );
                }
            },
            seed
        );

        assert.equal(
            new TextDecoder().decode((await disk.read("entry.md"))?.content),
            buffer
        );
    });
}
