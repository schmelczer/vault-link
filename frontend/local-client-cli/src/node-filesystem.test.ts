import native, { writeFileSync } from "node:fs";
import {
    createIgnoreMatcher,
    LocalChangesDuringReconciliation
} from "sync-client";
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { NodeFileSystemOperations } from "sync-client/node";

function present<T>(value: T | undefined): T {
    assert.ok(value !== undefined, "Expected the entry to exist");
    return value;
}

async function listedPaths(disk: NodeFileSystemOperations): Promise<string[]> {
    const { files } = await disk.listFilesRecursively();
    return files.map((file) => file.path);
}

test("file lifecycle preserves bytes, fingerprints and nested paths", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-files-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const disk = new NodeFileSystemOperations(root);
    const file = "one/two/file.md";

    assert.equal(await disk.stat(file), undefined);

    const content = Buffer.from("text\r\n");
    await disk.write(file, { content });

    const before = await disk.stat(file);

    assert.equal(before?.size, content.length);
    assert.ok(before.fingerprint ?? "");
    assert.deepEqual(
        Buffer.from(present(await disk.read(file)).content),
        content
    );

    await disk.write(file, { content: Buffer.from("changed") });
    assert.notEqual((await disk.stat(file))?.fingerprint, before.fingerprint);

    await disk.rename(file, "three/renamed.md");

    assert.equal(await disk.stat(file), undefined);
    assert.equal(
        Buffer.from(
            present(await disk.read("three/renamed.md")).content
        ).toString(),
        "changed"
    );

    await disk.deleteFile("three/renamed.md");
    await disk.deleteFile("three/renamed.md");

    assert.equal(await disk.stat("three/renamed.md"), undefined);
});

test("NodeFileSystemOperations - removeEmptyDirectory removes only empty directories", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-test-"));
    const fsOps = new NodeFileSystemOperations(tempDir);

    try {
        await fs.mkdir(path.join(tempDir, "parent", "child"), {
            recursive: true
        });

        assert.equal(await fsOps.removeEmptyDirectory("parent"), false);
        assert.equal(await fsOps.removeEmptyDirectory("parent/child"), true);
        assert.equal(await fsOps.removeEmptyDirectory("parent"), true);
        assert.equal(await fsOps.stat("parent"), undefined);
        assert.equal(await fsOps.removeEmptyDirectory("parent"), true);
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("NodeFileSystemOperations - removeEmptyDirectory does not remove files", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-test-"));
    const fsOps = new NodeFileSystemOperations(tempDir);

    try {
        await fsOps.write("parent/file.txt", {
            content: new TextEncoder().encode("preserve me")
        });

        assert.equal(await fsOps.removeEmptyDirectory("parent"), false);
        assert.notEqual(await fsOps.stat("parent/file.txt"), undefined);
        assert.equal(
            await fsOps.removeEmptyDirectory("parent/file.txt"),
            false
        );
        assert.notEqual(await fsOps.stat("parent/file.txt"), undefined);
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("NodeFileSystemOperations - atomic text updates use current text and preserve bytes on updater failure", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-text-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const disk = new NodeFileSystemOperations(root);

    await disk.write("note.md", {
        content: new TextEncoder().encode("original text")
    });

    assert.equal(
        await disk.atomicUpdateText("note.md", (current) => {
            assert.deepEqual(current, { text: "original text", cursors: [] });
            return { text: "short", cursors: [] };
        }),
        "short"
    );
    await assert.rejects(
        disk.atomicUpdateText("note.md", () => {
            throw new Error("updater failed");
        }),
        /updater failed/
    );
    assert.equal(
        await fs.readFile(path.join(root, "note.md"), "utf8"),
        "short"
    );
    await assert.rejects(
        disk.atomicUpdateText("missing.md", () => ({
            text: "new",
            cursors: []
        }))
    );
    assert.equal(await disk.stat("missing.md"), undefined);
});

test("partial text and binary writes preserve existing files and leave new destinations absent", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-full-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const note = path.join(root, "note.md");
    await fs.writeFile(note, "local edit");

    const disk = new NodeFileSystemOperations(root, {
        write(fd): never {
            writeFileSync(fd, "partial");
            throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        }
    });

    await assert.rejects(
        disk.atomicUpdateText("note.md", () => ({
            text: "merged",
            cursors: []
        })),
        { code: "ENOSPC" }
    );

    for (const name of ["note.md", "new.bin"]) {
        await assert.rejects(
            disk.write(name, { content: new Uint8Array([1, 2]) }),
            { code: "ENOSPC" }
        );
    }

    assert.equal(await fs.readFile(note, "utf8"), "local edit");
    assert.deepEqual(await fs.readdir(root), ["note.md"]);
});

test("scan excludes a directory before inspecting its contents", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-prune-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    await fs.mkdir(path.join(root, "private"));
    await fs.writeFile(path.join(root, "note.md"), "visible");

    const disk = new NodeFileSystemOperations(root);

    await fs.symlink(
        path.join(root, "note.md"),
        path.join(root, "private", "link")
    );

    const { files, blocked } = await disk.listFilesRecursively({
        skip: createIgnoreMatcher(["private/**"])
    });

    assert.deepEqual(
        files.map((file) => file.path),
        ["note.md"]
    );
    assert.deepEqual(blocked, []);
    await assert.rejects(disk.listFilesRecursively(), /private.*link/);
});

test("interrupted moves preserve independent edits to source and destination at each native boundary", async (t) => {
    const ticket = "11111111-2222-4333-8444-555555555555";

    for (const boundary of ["move-staged", "copied", "unlinked"]) {
        for (const edit of ["none", "source", "destination", "both"]) {
            await t.test(boundary + " with " + edit, async (row) => {
                const root = await fs.mkdtemp(
                    path.join(os.tmpdir(), "vaultlink-move-")
                );
                row.after(async () =>
                    fs.rm(root, { recursive: true, force: true })
                );

                const source = path.join(root, "source.md");
                const destination = path.join(root, "target.md");

                await fs.writeFile(source, "original");

                const interrupted = new NodeFileSystemOperations(root, {
                    checkpoint(label): void {
                        if (
                            label ===
                            "native:" + boundary + ":source.md->target.md"
                        ) {
                            throw Error("interrupted");
                        }
                    }
                });

                await assert.rejects(
                    interrupted.recoverableRename(
                        "source.md",
                        "target.md",
                        ticket,
                        false
                    ),
                    /interrupted/
                );

                const editedSource = edit === "source" || edit === "both";
                const editedDestination =
                    edit === "destination" || edit === "both";

                if (editedSource) {
                    await fs.writeFile(source, "edited source");
                }

                if (editedDestination) {
                    const replacement = path.join(root, "replacement");
                    await fs.writeFile(replacement, "edited destination");
                    await fs.rename(replacement, destination);
                }

                const restarted = new NodeFileSystemOperations(root);

                const published = await restarted.recoverableRename(
                    "source.md",
                    "target.md",
                    ticket,
                    true
                );

                await restarted.finishRename("target.md", ticket);

                assert.equal(
                    published,
                    !editedDestination &&
                        (boundary === "copied" ||
                            (boundary === "unlinked" && !editedSource))
                );

                const expected = new Map<string, string>();

                if (published) {
                    expected.set("target.md", "original");
                } else if (boundary === "move-staged") {
                    expected.set("source.md", "original");
                } else {
                    expected.set(`recovered-${ticket}.md`, "original");
                }

                if (editedSource) {
                    expected.set("source.md", "edited source");
                }

                if (editedDestination) {
                    expected.set("target.md", "edited destination");
                }

                assert.deepEqual(
                    (await fs.readdir(root)).sort(),
                    [...expected.keys()].sort()
                );

                for (const [file, bytes] of expected) {
                    assert.equal(
                        await fs.readFile(path.join(root, file), "utf8"),
                        bytes
                    );
                }
            });
        }
    }
});

test("recovery requires publication evidence and keeps it until the caller commits", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-proof-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const disk = new NodeFileSystemOperations(root);
    const ticket = "11111111-2222-4333-8444-555555555555";

    await fs.writeFile(path.join(root, "unrelated"), "a");

    assert.equal(
        await disk.recoverableRename("missing", "unrelated", ticket, true),
        false
    );

    await disk.recoverableRename("unrelated", "target", ticket, false);

    assert.equal(
        await disk.recoverableRename("unrelated", "target", ticket, true),
        true
    );

    await disk.finishRename("target", ticket);
    assert.deepEqual(await fs.readdir(root), ["target"]);
});

test("a file created at the destination during a move is preserved, even with identical bytes", async (t) => {
    const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "vaultlink-collision-")
    );
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    await fs.writeFile(path.join(root, "source.md"), "original");

    const ticket = "11111111-2222-4333-8444-555555555555";
    const disk = new NodeFileSystemOperations(root, {
        checkpoint(label): void {
            if (label === "native:unlinked:source.md->target.md") {
                writeFileSync(path.join(root, "target.md"), "original", {
                    flag: "wx"
                });
            }
        }
    });

    assert.equal(
        await disk.recoverableRename("source.md", "target.md", ticket, false),
        false
    );

    await disk.finishRename("target.md", ticket);

    assert.deepEqual((await fs.readdir(root)).sort(), [
        `recovered-${ticket}.md`,
        "target.md"
    ]);

    for (const name of await fs.readdir(root)) {
        assert.equal(
            await fs.readFile(path.join(root, name), "utf8"),
            "original"
        );
    }
});

test("a scan cleans up a published move after the caller commits", async (t) => {
    const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "vaultlink-committed-")
    );
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    await fs.writeFile(path.join(root, "source"), "original");

    const disk = new NodeFileSystemOperations(root);
    const ticket = "11111111-2222-4333-8444-555555555555";

    assert.equal(
        await disk.recoverableRename("source", "target", ticket, false),
        true
    );
    assert.deepEqual(await listedPaths(disk), ["target"]);
    assert.deepEqual(await fs.readdir(root), ["target"]);
});

test("a scan preserves the staged copy when the published destination was replaced", async (t) => {
    const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "vaultlink-orphaned-move-")
    );
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const disk = new NodeFileSystemOperations(root);
    const ticket = "11111111-2222-4333-8444-555555555555";

    await fs.writeFile(path.join(root, "source"), "original");
    await disk.recoverableRename("source", "target", ticket, false);
    await fs.writeFile(path.join(root, "edit"), "external edit");
    await fs.rename(path.join(root, "edit"), path.join(root, "target"));

    assert.deepEqual(await listedPaths(disk), [
        `recovered-${ticket}`,
        "target"
    ]);
    assert.equal(
        await fs.readFile(path.join(root, `recovered-${ticket}`), "utf8"),
        "original"
    );
    assert.equal(
        await fs.readFile(path.join(root, "target"), "utf8"),
        "external edit"
    );
});

test("a pending move survives a replaced destination and repeated recovery", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-pending-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const ticket = "11111111-2222-4333-8444-555555555555";
    const receipt = path.join(root, `.vaultlink-move-${ticket}.tmp`);
    const conflict = path.join(root, `recovered-${ticket}.md`);

    await fs.writeFile(receipt, "original");
    await fs.writeFile(path.join(root, "to.md"), "unrelated");

    // Recovery copied the conflict file and stopped before removing the receipt.
    await fs.copyFile(receipt, conflict);

    const disk = new NodeFileSystemOperations(root);

    for (let i = 0; i < 2; i++) {
        assert.equal(
            await disk.recoverableRename("from.md", "to.md", ticket, true),
            false
        );
    }

    await disk.finishRename("to.md", ticket);

    assert.deepEqual((await fs.readdir(root)).sort(), [
        path.basename(conflict),
        "to.md"
    ]);
    assert.equal(await fs.readFile(conflict, "utf8"), "original");
    assert.equal(
        await fs.readFile(path.join(root, "to.md"), "utf8"),
        "unrelated"
    );
});

test("a scan retains the last copy from an orphaned cross-volume move", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-orphan-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const id = "11111111-2222-4333-8444-555555555555";
    const receipt = path.join(root, `.vaultlink-move-${id}.tmp`);

    await fs.writeFile(receipt, "only copy");

    await fs.writeFile(
        path.join(root, `.vaultlink-write-${id}.tmp`),
        "partial"
    );

    const disk = new NodeFileSystemOperations(root);

    assert.deepEqual(await listedPaths(disk), [`recovered-${id}`]);
    assert.equal(
        await fs.readFile(path.join(root, `recovered-${id}`), "utf8"),
        "only copy"
    );
});

test("a recovery conflict preserves the move receipt and the occupied sibling", async (t) => {
    const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "vaultlink-conflict-")
    );
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const id = "11111111-2222-4333-8444-555555555555";
    const receipt = path.join(root, `.vaultlink-move-${id}.tmp`);
    const sibling = path.join(root, `recovered-${id}`);

    await fs.writeFile(receipt, "original");
    await fs.writeFile(sibling, "unrelated");

    const disk = new NodeFileSystemOperations(root);

    await assert.rejects(disk.listFilesRecursively(), /Recovery conflict/);
    assert.equal(await fs.readFile(receipt, "utf8"), "original");
    assert.equal(await fs.readFile(sibling, "utf8"), "unrelated");
});

test("a scan reclaims abandoned writes and reports protected links", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-reclaim-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const ticket = "11111111-2222-4333-8444-555555555555";

    await fs.writeFile(path.join(root, "note.md"), "local bytes");

    await fs.writeFile(
        path.join(root, `.vaultlink-write-${ticket}.tmp`),
        "partial"
    );

    await fs.symlink(path.join(root, "missing"), path.join(root, "private"));

    const disk = new NodeFileSystemOperations(root);

    const { files, blocked } = await disk.listFilesRecursively({
        unsupported: "report"
    });

    assert.deepEqual(
        files.map((file) => file.path),
        ["note.md"]
    );
    assert.deepEqual(blocked, ["private"]);
    assert.equal(
        await fs.readFile(path.join(root, "note.md"), "utf8"),
        "local bytes"
    );
    assert.deepEqual((await fs.readdir(root)).sort(), ["note.md", "private"]);
});

test("a subtree scan only recovers supported staging files", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-scan-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const folder = path.join(root, "notes");
    const privateDir = path.join(
        folder,
        ".vaultlink-unknown-11111111-2222-4333-8444-555555555555.tmp"
    );

    await fs.mkdir(privateDir, { recursive: true });
    await fs.writeFile(path.join(privateDir, "one.md"), "private");
    await fs.writeFile(path.join(folder, "one.md"), "new");
    await fs.writeFile(path.join(root, "outside.md"), "outside the scan");

    const disk = new NodeFileSystemOperations(root);

    const { files } = await disk.listFilesRecursively({
        root: "notes",
        skip: createIgnoreMatcher([])
    });

    assert.deepEqual(
        files.map((file) => file.path),
        ["notes/one.md"]
    );
    assert.equal(files[0]?.stat?.size, "new".length);
    assert.equal(
        await fs.readFile(path.join(privateDir, "one.md"), "utf8"),
        "private"
    );
});

test("recovery removes a staging link without uploading a partial file", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-link-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const staged = path.join(
        root,
        `.vaultlink-write-${crypto.randomUUID()}.tmp`
    );
    const target = path.join(root, "clip.bin");
    const content = Buffer.alloc(140000, 65);
    await fs.writeFile(staged, content);
    await fs.link(staged, target);

    const disk = new NodeFileSystemOperations(root);
    const paths = await listedPaths(disk);

    assert.deepEqual(paths, ["clip.bin"]);
    assert.equal((await fs.stat(target)).nlink, 1);
    assert.deepEqual(await fs.readFile(target), content);
});

test("creates, guarded writes, moves and deletes work on a volume without hard links", async (t) => {
    const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "vaultlink-linkless-")
    );
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const blocked = t.mock.method(native, "linkSync", () => {
        throw Object.assign(Error("unsupported"), { code: "ENOTSUP" });
    });

    const disk = new NodeFileSystemOperations(root);
    const original = Buffer.from("original");
    const changed = Buffer.from("changed");

    await disk.writeIfUnchanged("note", undefined, { content: original });

    await assert.rejects(
        disk.writeIfUnchanged("note", undefined, { content: changed }),
        LocalChangesDuringReconciliation
    );
    await assert.rejects(
        disk.writeIfUnchanged("note", changed, { content: changed }),
        LocalChangesDuringReconciliation
    );

    await disk.writeIfUnchanged("note", original, { content: changed });
    await disk.rename("note", "moved");

    await assert.rejects(
        disk.deleteIfUnchanged("moved", original),
        LocalChangesDuringReconciliation
    );
    assert.deepEqual(await fs.readFile(path.join(root, "moved")), changed);

    await disk.deleteIfUnchanged("moved", changed);

    assert.deepEqual(await fs.readdir(root), []);
    // Both creation and move tested the no-link fallback.
    assert.equal(blocked.mock.callCount(), 2);
});

test("a local save at the deletion boundary survives a guarded delete", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-delete-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const note = path.join(root, "note");
    await fs.writeFile(note, "original");

    const disk = new NodeFileSystemOperations(root, {
        checkpoint(label): void {
            if (label === "native:before-unlink:note") {
                writeFileSync(note, "local edit");
            }
        }
    });

    await assert.rejects(
        disk.deleteIfUnchanged("note", Buffer.from("original")),
        LocalChangesDuringReconciliation
    );
    assert.equal(await fs.readFile(note, "utf8"), "local edit");
    assert.deepEqual(await fs.readdir(root), ["note"]);
});
