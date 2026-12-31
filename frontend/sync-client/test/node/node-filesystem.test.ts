import native, { writeFileSync } from "node:fs";
import { parseRequestId, isReservedPath } from "sync-client/host";
import { SyncError } from "sync-client";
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

async function move(
    disk: NodeFileSystemOperations,
    from: string,
    to: string
): Promise<void> {
    const ticket = parseRequestId(crypto.randomUUID());

    assert.ok(await disk.recoverableRename(from, to, ticket, false));
    await disk.finishRename(to, ticket);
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

    await disk.writeIfUnchanged(file, undefined, { content });

    const before = await disk.stat(file);

    assert.equal(before?.size, content.length);
    assert.ok(before.fingerprint ?? "");
    assert.deepEqual(
        Buffer.from(present(await disk.read(file)).content),
        content
    );

    const changed = Buffer.from("changed");

    await disk.writeIfUnchanged(file, content, { content: changed });

    assert.notEqual((await disk.stat(file))?.fingerprint, before.fingerprint);

    await disk.createDirectory("three");
    await move(disk, file, "three/renamed.md");

    assert.equal(await disk.stat(file), undefined);
    assert.equal(
        Buffer.from(
            present(await disk.read("three/renamed.md")).content
        ).toString(),
        "changed"
    );

    await disk.deleteIfUnchanged("three/renamed.md", changed);
    await disk.deleteIfUnchanged("three/renamed.md", changed);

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
        await fsOps.writeIfUnchanged("parent/file.txt", undefined, {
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

test("guarded replacements reject stale bytes and missing files", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-text-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const disk = new NodeFileSystemOperations(root);
    const original = new TextEncoder().encode("original");
    const replacement = { content: new TextEncoder().encode("short") };

    await disk.writeIfUnchanged("note.md", undefined, { content: original });
    await disk.writeIfUnchanged("note.md", original, replacement);

    await assert.rejects(
        disk.writeIfUnchanged("note.md", original, replacement)
    );
    await assert.rejects(
        disk.writeIfUnchanged("missing.md", original, replacement)
    );
    assert.equal(
        await fs.readFile(path.join(root, "note.md"), "utf8"),
        "short"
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
        disk.writeIfUnchanged(
            "note.md",
            new TextEncoder().encode("local edit"),
            {
                content: new TextEncoder().encode("merged")
            }
        ),
        { code: "ENOSPC" }
    );

    for (const name of ["note.md", "new.bin"]) {
        await assert.rejects(
            disk.writeIfUnchanged(
                name,
                name === "note.md" ? Buffer.from("local edit") : undefined,
                { content: new Uint8Array([1, 2]) }
            ),
            { code: "ENOSPC" }
        );
    }

    assert.equal(await fs.readFile(note, "utf8"), "local edit");
    const listing = await disk.listFilesRecursively({ readOnly: true });

    assert.deepEqual(
        listing.files.map((entry) => entry.path),
        ["note.md"]
    );
    assert.ok(listing.blocked.every((entry) => entry === "._note.md"));
});

test("scan prunes metadata directories before inspecting its contents", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-prune-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    await fs.mkdir(path.join(root, ".vaultlink"));
    await fs.writeFile(path.join(root, "note.md"), "visible");

    const disk = new NodeFileSystemOperations(root);

    const link = path.join(root, ".vaultlink", "link");

    if (process.platform === "win32") {
        await fs.symlink(path.join(root, "missing"), link, "junction");
    } else {
        await fs.symlink(path.join(root, "note.md"), link);
    }

    const { files, blocked } = await disk.listFilesRecursively({
        skip: isReservedPath
    });

    assert.deepEqual(
        files.map((file) => file.path),
        ["note.md"]
    );
    assert.deepEqual(blocked, []);

    const full = await disk.listFilesRecursively();

    assert.deepEqual(full.blocked, [".vaultlink/link"]);
    await assert.rejects(disk.read(".vaultlink/link"), /vaultlink.*link/);
});

test("interrupted moves preserve independent edits to source and destination at each native boundary", async (t) => {
    const ticket = parseRequestId("11111111-2222-4333-8444-555555555555");

    for (const boundary of ["move-staged", "copied", "unlinked", "linked"]) {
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
                            boundary === "linked" ||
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
    const ticket = parseRequestId("11111111-2222-4333-8444-555555555555");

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

    const ticket = parseRequestId("11111111-2222-4333-8444-555555555555");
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
    const ticket = parseRequestId("11111111-2222-4333-8444-555555555555");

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
    const ticket = parseRequestId("11111111-2222-4333-8444-555555555555");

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

    const ticket = parseRequestId("11111111-2222-4333-8444-555555555555");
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

test("a move marker without a source revision cannot discard the staged file", async (t) => {
    const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "vaultlink-revision-")
    );
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const id = crypto.randomUUID();
    const destination = path.join(root, "note.md");

    await fs.writeFile(destination, "published");
    const stat = await fs.stat(destination, { bigint: true });
    const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(":");

    await fs.writeFile(
        path.join(root, ".vaultlink-move-" + id + ".tmp"),
        "staged edit"
    );
    await fs.writeFile(
        path.join(root, ".vaultlink-write-" + id + ".tmp"),
        identity + "\0note.md"
    );

    const disk = new NodeFileSystemOperations(root);
    const paths = await listedPaths(disk);

    assert.deepEqual(paths.sort(), ["note.md", "recovered-" + id]);
    assert.equal(await fs.readFile(destination, "utf8"), "published");
    assert.equal(
        await fs.readFile(path.join(root, "recovered-" + id), "utf8"),
        "staged edit"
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

    const ticket = parseRequestId("11111111-2222-4333-8444-555555555555");

    await fs.writeFile(path.join(root, "note.md"), "local bytes");

    await fs.writeFile(
        path.join(root, `.vaultlink-write-${ticket}.tmp`),
        "partial"
    );

    await fs.symlink(
        path.join(root, "missing"),
        path.join(root, "private"),
        "junction"
    );

    const disk = new NodeFileSystemOperations(root);

    const { files, blocked } = await disk.listFilesRecursively();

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

test("a vault scan leaves unknown staging directories untouched", async (t) => {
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

    const disk = new NodeFileSystemOperations(root);

    const { files } = await disk.listFilesRecursively({
        skip: isReservedPath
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
        SyncError.isLocalChange
    );
    await assert.rejects(
        disk.writeIfUnchanged("note", changed, { content: changed }),
        SyncError.isLocalChange
    );

    await disk.writeIfUnchanged("note", original, { content: changed });
    await move(disk, "note", "moved");

    await assert.rejects(
        disk.deleteIfUnchanged("moved", original),
        SyncError.isLocalChange
    );
    assert.deepEqual(await fs.readFile(path.join(root, "moved")), changed);

    await disk.deleteIfUnchanged("moved", changed);

    assert.deepEqual(await fs.readdir(root), []);
    // A replacement also uses exclusive publication after capturing the original.
    assert.equal(blocked.mock.callCount(), 3);
});

test("an exclusive copy on a linkless volume cannot overwrite a last-moment save", async (t) => {
    const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "vaultlink-linkless-")
    );
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const target = path.join(root, "note");
    await fs.writeFile(target, "before");
    const disk = new NodeFileSystemOperations(root);

    t.mock.method(native, "linkSync", () => {
        throw Object.assign(Error("unsupported"), { code: "ENOTSUP" });
    });

    const copy = native.copyFileSync;
    t.mock.method(
        native,
        "copyFileSync",
        (source: string, destination: string, mode: number) => {
            if (destination === target) {
                writeFileSync(target, "latest");
            }

            copy(source, destination, mode);
        }
    );

    await assert.rejects(
        disk.writeIfUnchanged("note", Buffer.from("before"), {
            content: Buffer.from("remote")
        }),
        SyncError.isLocalChange
    );

    assert.equal(await fs.readFile(target, "utf8"), "latest");

    const recovered = (await listedPaths(disk)).filter(
        (name) => name !== "note"
    );
    assert.equal(recovered.length, 1);
    assert.equal(
        await fs.readFile(path.join(root, present(recovered[0])), "utf8"),
        "before"
    );
});

test("an edit during linkless publication acknowledgement survives and requests a rescan", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-copy-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const disk = new NodeFileSystemOperations(root);
    const target = path.join(root, "note.bin");
    await fs.writeFile(target, "before");
    const receipts: string[] = [];

    t.mock.method(native, "linkSync", () => {
        throw Object.assign(Error("unsupported"), { code: "ENOTSUP" });
    });

    await assert.rejects(
        disk.writeIfUnchanged(
            "note.bin",
            Buffer.from("before"),
            { content: Buffer.from("remote") },
            undefined,
            async (id) => {
                receipts.push(id);

                if (receipts.length === 2) {
                    // exFAT can assign a new inode when an editor truncates
                    // the file. Compare the receipt before making that edit.
                    assert.equal(
                        id,
                        (await disk.stat("note.bin"))?.publicationId
                    );
                    await fs.writeFile(target, "latest");
                }
            }
        ),
        SyncError.isLocalChange
    );

    assert.equal(receipts.length, 2);
    assert.equal(await fs.readFile(target, "utf8"), "latest");
    assert.deepEqual(await listedPaths(disk), ["note.bin"]);
});

test("linkless recovery recognizes a complete copied replacement after an interruption", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-copy-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const target = path.join(root, "note.bin");
    await fs.writeFile(target, "before");

    t.mock.method(native, "linkSync", () => {
        throw Object.assign(Error("unsupported"), { code: "ENOTSUP" });
    });

    const disk = new NodeFileSystemOperations(root, {
        checkpoint(label): void {
            if (label === "native:installed:note.bin") {
                throw new Error("Interrupted");
            }
        }
    });

    await assert.rejects(
        disk.writeIfUnchanged("note.bin", Buffer.from("before"), {
            content: Buffer.from("remote")
        }),
        /Interrupted/u
    );

    assert.deepEqual(await listedPaths(disk), ["note.bin"]);
    assert.equal(await fs.readFile(target, "utf8"), "remote");
});

for (const boundary of ["captured", "installed"]) {
    test(`a native save at the ${boundary} boundary keeps both versions`, async (t) => {
        const root = await fs.mkdtemp(
            path.join(os.tmpdir(), "vaultlink-late-")
        );
        t.after(async () => fs.rm(root, { recursive: true, force: true }));
        const target = path.join(root, "note.bin");
        await fs.writeFile(target, "before");
        await using handle = await fs.open(target, "r+");

        const disk = new NodeFileSystemOperations(root, {
            checkpoint(point): void {
                if (point !== "native:" + boundary + ":note.bin") {
                    return;
                }

                if (boundary === "captured") {
                    writeFileSync(target, "latest");
                } else {
                    // A handle opened before displacement still addresses the
                    // held file, even after a replacement owns the old name.
                    native.writeSync(handle.fd, "latest", 0);
                    native.fsyncSync(handle.fd);
                }
            }
        });

        await assert.rejects(
            disk.writeIfUnchanged("note.bin", Buffer.from("before"), {
                content: Buffer.from("remote")
            }),
            SyncError.isLocalChange
        );

        const paths = await listedPaths(disk);
        const sibling = present(
            paths.find((name) => name.startsWith("recovered-"))
        );

        assert.equal(paths.length, 2);
        assert.equal(
            await fs.readFile(target, "utf8"),
            boundary === "captured" ? "latest" : "remote"
        );
        assert.equal(
            await fs.readFile(path.join(root, sibling), "utf8"),
            boundary === "captured" ? "before" : "latest"
        );
    });
}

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
        SyncError.isLocalChange
    );
    assert.equal(await fs.readFile(note, "utf8"), "local edit");
    assert.deepEqual(await listedPaths(disk), ["note"]);
});

test("a save through an open source handle survives move acknowledgement", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-handle-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const ticket = parseRequestId(crypto.randomUUID());
    const disk = new NodeFileSystemOperations(root);
    const source = path.join(root, "old.md");
    await fs.writeFile(source, "original");
    await using handle = await fs.open(source, "r+");

    await disk.recoverableRename("old.md", "new.md", ticket, false);
    await handle.writeFile("late save");
    await disk.finishRename("new.md", ticket);

    assert.deepEqual(await listedPaths(disk), ["new.md"]);
    assert.equal(
        await fs.readFile(path.join(root, "new.md"), "utf8"),
        "late save"
    );

    await handle.write("newer save", 0);

    assert.equal(
        await fs.readFile(path.join(root, "new.md"), "utf8"),
        "newer save"
    );
});

test("interrupted replacement restores the held copy without overwriting another save", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vaultlink-hold-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const disk = new NodeFileSystemOperations(root);

    for (const occupied of [false, true]) {
        const id = crypto.randomUUID();
        const name = occupied ? "occupied.md" : "vacant.md";
        const marker = path.join(root, ".vaultlink-origin-" + id + ".tmp");
        const held = path.join(root, ".vaultlink-hold-" + id + ".tmp");
        await fs.writeFile(
            marker,
            JSON.stringify([name, "digest", "previous"])
        );
        await fs.writeFile(held, "saved");

        if (occupied) {
            await fs.writeFile(path.join(root, name), "another save");
        }

        await disk.listFilesRecursively();
        await disk.listFilesRecursively();

        const restored = occupied ? "recovered-" + id + ".md" : name;
        assert.equal(
            await fs.readFile(path.join(root, restored), "utf8"),
            "saved"
        );
        assert.equal(
            await fs.readFile(path.join(root, name), "utf8"),
            occupied ? "another save" : "saved"
        );
        assert.ok(
            (await fs.readdir(root)).every(
                (file) => !file.startsWith(".vaultlink-")
            )
        );
    }
});

test("scans protect Mac attribute files without hiding ordinary dot-underscore names", async (t) => {
    const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "vaultlink-sidecars-")
    );
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const disk = new NodeFileSystemOperations(root);
    const header = Buffer.from("00051607000200004d6163204f532058", "hex");
    await fs.writeFile(path.join(root, "._sidecar"), header);
    await fs.writeFile(path.join(root, "._user"), "user note");

    const listing = await disk.listFilesRecursively({ readOnly: true });

    assert.deepEqual(
        listing.files.map((file) => file.path),
        ["._user"]
    );
    assert.ok(listing.blocked.includes("._sidecar"));
});
