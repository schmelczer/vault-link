import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { NodeFileSystemOperations } from "../local-client-cli/src/node-filesystem";
import {
    ClientStore,
    createEmptySyncState
} from "../sync-client/src/persistence/store";
import { applyFilePlan } from "../sync-client/src/file-operations/file-apply";
import type { ServerConfig } from "../sync-client/src/services/server-config";
import { toHashedSnapshot } from "../sync-client/src/snapshot";

test(
    "real filesystem: direct updates, unsafe entries, and file swaps",
    { timeout: 20_000 },
    async () => {
        const directory = await fs.mkdtemp(
            path.join(tmpdir(), "vault-link-real-fs-")
        );
        try {
            const root = path.join(directory, "vault");
            await fs.mkdir(root);
            const disk = new NodeFileSystemOperations(root);
            const snapshot = (text: string) => ({
                content: new TextEncoder().encode(text)
            });
            await disk.write("updated.bin", snapshot("first"));
            await disk.write("updated.bin", snapshot("second"));
            assert.equal(
                Buffer.from(
                    (await disk.read("updated.bin"))!.content
                ).toString(),
                "second"
            );
            for (const unsafe of [
                "../outside",
                "/absolute",
                "folder/../outside"
            ]) {
                await assert.rejects(
                    disk.write(unsafe, snapshot("blocked")),
                    /Unsafe path/
                );
                await assert.rejects(disk.read(unsafe), /Unsafe path/);
            }
            // POSIX filenames can contain colons. The engine, not the adapter,
            // allocates their portable names for sync.
            if (process.platform !== "win32") {
                await fs.writeFile(
                    path.join(root, "local:name.md"),
                    "local name"
                );
                assert.equal(
                    Buffer.from(
                        (await disk.read("local:name.md"))!.content
                    ).toString(),
                    "local name"
                );
                await disk.rename("local:name.md", "portable-name.md");
            }
            await disk.write("a.md", snapshot("A"));
            await disk.write("b.md", snapshot("B"));
            // A file in an ancestor position makes descendants absent.
            assert.equal(await disk.stat("a.md/absent.md"), undefined);
            assert.equal(await disk.read("a.md/absent.md"), undefined);
            await assert.rejects(disk.rename("a.md", "b.md"));
            assert.equal(await disk.removeEmptyDirectory("a.md"), false);
            await fs.symlink("a.md", path.join(root, "symlink"));
            await assert.rejects(disk.read("symlink"), /Symlink/);
            await fs.unlink(path.join(root, "symlink"));
            await fs.link(path.join(root, "a.md"), path.join(root, "hardlink"));
            await assert.rejects(disk.read("a.md"), /hardlink/);
            await fs.unlink(path.join(root, "hardlink"));
            // No-replace renames also protect case/normalization aliases.
            for (const [original, alias] of [
                ["Case.bin", "case.bin"],
                ["é.bin", "e\u0301.bin"]
            ]) {
                await disk.write(original, snapshot("original bytes"));
                await disk.write("alias-source.bin", snapshot("alias bytes"));
                if ((await disk.stat(alias)) !== undefined)
                    await assert.rejects(
                        disk.rename("alias-source.bin", alias)
                    );
                else {
                    await disk.rename("alias-source.bin", alias);
                    assert.equal(
                        Buffer.from(
                            (await disk.read(alias))!.content
                        ).toString(),
                        "alias bytes"
                    );
                }
                assert.equal(
                    Buffer.from(
                        (await disk.read(original))!.content
                    ).toString(),
                    "original bytes"
                );
            }
            const initial = createEmptySyncState("real");
            initial.docs = {
                a: {
                    path: "a.md",
                    observedHash: (
                        await toHashedSnapshot((await disk.read("a.md"))!)
                    ).hash
                },
                b: {
                    path: "b.md",
                    observedHash: (
                        await toHashedSnapshot((await disk.read("b.md"))!)
                    ).hash
                }
            };
            const store = await ClientStore.load(
                {
                    load: async () => ({ sync: initial }),
                    save: async () => {}
                },
                () => "real"
            );
            const next = store.cloneSync();
            next.docs.a.path = "b.md";
            next.docs.b.path = "a.md";
            await applyFilePlan(
                {
                    fs: disk,
                    store,
                    serverConfig: {
                        getConfig: async () => ({
                            mergeableFileExtensions: ["md"]
                        })
                    } as ServerConfig,
                    isProtectedFile: () => false
                },
                {
                    target: next,
                    writes: {},
                    assertRevision: () => {}
                }
            );
            assert.equal(
                Buffer.from((await disk.read("a.md"))!.content).toString(),
                "B"
            );
            assert.equal(
                Buffer.from((await disk.read("b.md"))!.content).toString(),
                "A"
            );
        } finally {
            await fs.rm(directory, { recursive: true });
        }
    }
);
