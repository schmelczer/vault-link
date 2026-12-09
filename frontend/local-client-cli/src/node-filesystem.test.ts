import { writeFileSync } from "node:fs";
import { createIgnoreMatcher } from "sync-client";
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { NodeFileSystemOperations } from "./node-filesystem";

test("NodeFileSystemOperations - read and write files", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-test-"));
    const fsOps = new NodeFileSystemOperations(tempDir);

    try {
        const content = new TextEncoder().encode("Hello, world!");
        await fsOps.write("test.txt", { content });

        const readContent = await fsOps.read("test.txt");
        assert.equal(
            new TextDecoder().decode(readContent!.content),
            "Hello, world!"
        );
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("NodeFileSystemOperations - create nested directories with forward slashes", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-test-"));
    const fsOps = new NodeFileSystemOperations(tempDir);

    try {
        const content = new TextEncoder().encode("Nested file");
        // Always use forward slashes in API
        await fsOps.write("dir1/dir2/test.txt", { content });

        const readContent = await fsOps.read("dir1/dir2/test.txt");
        assert.equal(
            new TextDecoder().decode(readContent!.content),
            "Nested file"
        );
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("NodeFileSystemOperations - stat existence with forward slashes", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-test-"));
    const fsOps = new NodeFileSystemOperations(tempDir);

    try {
        assert.equal(await fsOps.stat("test.txt"), undefined);

        await fsOps.write("test.txt", {
            content: new TextEncoder().encode("test")
        });

        assert.notEqual(await fsOps.stat("test.txt"), undefined);
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("NodeFileSystemOperations - deleteFile with forward slashes", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-test-"));
    const fsOps = new NodeFileSystemOperations(tempDir);

    try {
        await fsOps.write("test.txt", {
            content: new TextEncoder().encode("test")
        });
        assert.notEqual(await fsOps.stat("test.txt"), undefined);

        await fsOps.deleteFile("test.txt");
        assert.equal(await fsOps.stat("test.txt"), undefined);

        await fsOps.deleteFile("test.txt");
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("NodeFileSystemOperations - rename with forward slashes", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-test-"));
    const fsOps = new NodeFileSystemOperations(tempDir);

    try {
        const content = new TextEncoder().encode("test content");
        await fsOps.write("old.txt", { content });

        await fsOps.rename("old.txt", "new.txt");

        assert.equal(await fsOps.stat("old.txt"), undefined);
        assert.notEqual(await fsOps.stat("new.txt"), undefined);

        const readContent = await fsOps.read("new.txt");
        assert.equal(
            new TextDecoder().decode(readContent!.content),
            "test content"
        );
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("NodeFileSystemOperations - rename to nested path with forward slashes", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-test-"));
    const fsOps = new NodeFileSystemOperations(tempDir);

    try {
        const content = new TextEncoder().encode("test content");
        await fsOps.write("old.txt", { content });

        await fsOps.rename("old.txt", "dir1/dir2/new.txt");

        assert.equal(await fsOps.stat("old.txt"), undefined);
        assert.notEqual(await fsOps.stat("dir1/dir2/new.txt"), undefined);
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("NodeFileSystemOperations - stat", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-test-"));
    const fsOps = new NodeFileSystemOperations(tempDir);

    try {
        const content = new TextEncoder().encode("Hello!");
        await fsOps.write("test.txt", { content });

        const first = (await fsOps.stat("test.txt"))!;
        assert.equal(first.size, content.length);
        assert.equal(typeof first.fingerprint, "string");

        await fsOps.write("test.txt", {
            content: new TextEncoder().encode("Hello, updated!")
        });
        const second = (await fsOps.stat("test.txt"))!;
        assert.notEqual(second.fingerprint, first.fingerprint);
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("NodeFileSystemOperations - handles paths with forward slashes on all platforms", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-test-"));
    const fsOps = new NodeFileSystemOperations(tempDir);

    try {
        // API should always accept forward slashes
        const testPath = "deep/nested/directory/file.txt";
        const content = new TextEncoder().encode("test");

        await fsOps.write(testPath, { content });
        assert.notEqual(await fsOps.stat(testPath), undefined);

        const readContent = await fsOps.read(testPath);
        assert.equal(new TextDecoder().decode(readContent!.content), "test");

        await fsOps.deleteFile(testPath);
        assert.equal(await fsOps.stat(testPath), undefined);
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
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
        write(fd) {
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
    const stat = disk.stat.bind(disk);
    t.mock.method(disk, "stat", async (relative: string) => {
        if (relative.startsWith("private")) throw new Error("inaccessible");
        return stat(relative);
    });
    assert.deepEqual(
        await disk.listFilesRecursively(
            "",
            createIgnoreMatcher(["private/**"])
        ),
        ["note.md"]
    );
    await assert.rejects(disk.listFilesRecursively(), /inaccessible/);
});

test("interrupted moves preserve independent edits to source and destination at each native boundary", async (t) => {
    const ticket = "11111111-2222-4333-8444-555555555555";
    for (const boundary of ["move-staged", "copied", "unlinked"]) {
        for (const edit of ["none", "source", "destination", "both"]) {
            await t.test(boundary + " with " + edit, async (row) => {
                const root = await fs.mkdtemp(
                    path.join(os.tmpdir(), "vaultlink-move-")
                );
                row.after(() => fs.rm(root, { recursive: true, force: true }));
                const source = path.join(root, "source.md");
                const destination = path.join(root, "target.md");
                await fs.writeFile(source, "original");
                const interrupted = new NodeFileSystemOperations(root, {
                    checkpoint(label) {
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
