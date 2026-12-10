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
import { NodeFileSystemOperations } from "../../sync-client/node/node-filesystem";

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
    assert.ok((before?.fingerprint) ?? "");
    assert.deepEqual(Buffer.from((await disk.read(file))!.content), content);
    await disk.write(file, { content: Buffer.from("changed") });
    assert.notEqual((await disk.stat(file))?.fingerprint, before.fingerprint);
    await disk.rename(file, "three/renamed.md");
    assert.equal(await disk.stat(file), undefined);
    assert.equal(
        Buffer.from((await disk.read("three/renamed.md"))!.content).toString(),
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
    assert.deepEqual(
        await disk.listFilesRecursively(
            "",
            createIgnoreMatcher(["private/**"])
        ),
        ["note.md"]
    );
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
                row.after(async () => fs.rm(root, { recursive: true, force: true }));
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
                if (editedSource) await fs.writeFile(source, "edited source");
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
                    boundary !== "move-staged" && !editedDestination
                );
                const expected = new Map<string, string>();
                if (published) expected.set("target.md", "original");
                else expected.set("source.md", "original");
                if (editedSource) expected.set("source.md", "edited source");
                if (editedDestination)
                    expected.set("target.md", "edited destination");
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

test("scan restores interrupted edits, reclaims abandoned staging and reports protected links", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-reclaim-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const ticket = "11111111-2222-4333-8444-555555555555";
    const edit = path.join(root, `.vaultlink-edit-${ticket}.tmp`);
    await fs.mkdir(edit);
    await fs.writeFile(path.join(edit, "note.md"), "local bytes");
    await fs.writeFile(
        path.join(root, `.vaultlink-write-${ticket}.tmp`),
        "partial"
    );
    await fs.symlink(path.join(root, "missing"), path.join(root, "private"));
    const blocked: string[] = [];
    const disk = new NodeFileSystemOperations(root);
    const files = await disk.listFilesRecursively("", undefined, (p, stat) => {
        if (!stat) blocked.push(p);
    });
    assert.deepEqual(files, ["note.md"]);
    assert.deepEqual(blocked, ["private"]);
    assert.equal(
        await fs.readFile(path.join(root, "note.md"), "utf8"),
        "local bytes"
    );
    assert.deepEqual((await fs.readdir(root)).sort(), ["note.md", "private"]);
});

test("a subtree scan reports both files when an interrupted edit's path is occupied", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-recover-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const folder = path.join(root, "notes");
    const capture = path.join(
        folder,
        ".vaultlink-edit-11111111-2222-4333-8444-555555555555.tmp"
    );
    await fs.mkdir(capture, { recursive: true });
    await fs.writeFile(path.join(capture, "one.md"), "captured");
    await fs.writeFile(path.join(folder, "one.md"), "new");
    await fs.writeFile(path.join(root, "outside.md"), "outside the scan");

    const disk = new NodeFileSystemOperations(root);
    const sizes = new Map<string, number | undefined>();
    const files = await disk.listFilesRecursively(
        "notes",
        undefined,
        (file, stat) => {
            sizes.set(file, stat?.size);
        }
    );
    assert.equal(files.length, 2);
    const [original, recovered] = files;
    assert.equal(original, "notes/one.md");
    assert.match(recovered, /^notes\/recovered-[\da-f-]+\.md$/u);
    assert.equal(sizes.get(original), "new".length);
    assert.equal(sizes.get(recovered), "captured".length);
    assert.equal(await fs.readFile(path.join(root, original), "utf8"), "new");
    assert.equal(
        await fs.readFile(path.join(root, recovered), "utf8"),
        "captured"
    );
    assert.deepEqual(await disk.listFilesRecursively("notes"), files);
});

test("on a volume without hard-link support, guarded deletes still work and failed publications preserve the original", async (t) => {
    const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "vaultlink-linkless-")
    );
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const note = path.join(root, "note");
    const bytes = Buffer.from("original");
    await fs.writeFile(note, bytes);
    const disk = new NodeFileSystemOperations(root);
    t.mock.method(native, "linkSync", () => {
        throw Object.assign(Error("unsupported"), { code: "ENOTSUP" });
    });
    await assert.rejects(
        disk.write("new", { content: bytes }),
        /hard-link support/
    );
    await assert.rejects(
        disk.writeIfUnchanged("note", bytes, {
            content: Buffer.from("changed")
        }),
        /hard-link support/
    );
    await assert.rejects(disk.rename("note", "moved"), /hard-link support/);
    await assert.rejects(
        disk.deleteIfUnchanged("note", Buffer.from("stale")),
        LocalChangesDuringReconciliation
    );
    assert.deepEqual(await disk.listFilesRecursively(), ["note"]);
    assert.deepEqual(await fs.readdir(root), ["note"]);
    assert.deepEqual(await fs.readFile(note), bytes);
    await disk.deleteIfUnchanged("note", bytes);
    await disk.deleteIfUnchanged("note", bytes);
    assert.deepEqual(await fs.readdir(root), []);
});

test("a local save at the deletion boundary survives a guarded delete", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-delete-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const note = path.join(root, "note");
    await fs.writeFile(note, "original");
    const disk = new NodeFileSystemOperations(root, {
        checkpoint(label): void {
            if (label === "native:before-unlink:note")
                writeFileSync(note, "local edit");
        }
    });
    await assert.rejects(
        disk.deleteIfUnchanged("note", Buffer.from("original")),
        LocalChangesDuringReconciliation
    );
    assert.equal(await fs.readFile(note, "utf8"), "local edit");
    assert.deepEqual(await fs.readdir(root), ["note"]);
});
