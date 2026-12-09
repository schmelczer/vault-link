import { createIgnoreMatcher, FileKind } from "sync-client";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type { DataAdapter, Editor, EditorSelection } from "obsidian";
import { NodeFileSystemOperations } from "../../local-client-cli/src/node-filesystem";
import { ObsidianFileSystemOperations } from "./obsidian-file-system";
import { MobileFileSystemOperations } from "./mobile-file-system";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (content: Uint8Array) => new TextDecoder().decode(content);

test("Obsidian snapshots include unsaved editor text and restore merged selections", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-editor-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const disk = new NodeFileSystemOperations(root);
    await disk.write("note.md", { content: bytes("saved") });
    let value = "unsaved\ntext";
    let selections: EditorSelection[] = [
        { anchor: { line: 0, ch: 2 }, head: { line: 1, ch: 3 } }
    ];
    const editor = {
        getValue: () => value,
        listSelections: () => selections,
        setValue: (next: string) => {
            value = next;
        },
        setSelections: (next: EditorSelection[]) => {
            selections = next;
        }
    } as Editor;
    let openPath = "note.md";
    const note = {
        editor,
        save: async () => disk.write(openPath, { content: bytes(value) }),
        rename: async (to: string) => {
            await disk.rename(openPath, to);
            openPath = to;
            value += " while moving";
        }
    };
    const adapter = new ObsidianFileSystemOperations(disk, (file) =>
        file === openPath ? note : undefined
    );
    const snapshot = await adapter.read("note.md");
    assert.equal(text(snapshot!.content), value);
    assert.deepEqual(snapshot!.cursors, [
        { id: 0, position: 2 },
        { id: 1, position: 11 }
    ]);
    const activeStat = (await adapter.stat("note.md"))!;
    assert.equal(activeStat.size, bytes(value).length);
    assert.equal(activeStat.fingerprint, undefined);
    await adapter.write("note.md", {
        content: bytes("new\ntext"),
        cursors: [
            { id: 1, position: 7 },
            { id: 0, position: 1 }
        ]
    });
    assert.equal(value, "new\ntext");
    assert.equal(text((await disk.read("note.md"))!.content), value);
    assert.deepEqual(selections, [
        { anchor: { line: 0, ch: 1 }, head: { line: 1, ch: 3 } }
    ]);
    value = "unsaved again";
    selections = [{ anchor: { line: 0, ch: 0 }, head: { line: 0, ch: 2 } }];
    const updated = await adapter.atomicUpdateText("note.md", (current) => {
        assert.equal(current.text, "unsaved again");
        return {
            text: `prefix ${current.text}`,
            cursors: [
                { id: 0, position: 7 },
                { id: 1, position: 9 }
            ]
        };
    });
    assert.equal(updated, "prefix unsaved again");
    assert.equal(value, updated);
    assert.equal(text((await disk.read("note.md"))!.content), updated);
    assert.deepEqual(selections, [
        { anchor: { line: 0, ch: 7 }, head: { line: 0, ch: 9 } }
    ]);
    value = "edited before rename";
    selections = [{ anchor: { line: 0, ch: 1 }, head: { line: 0, ch: 4 } }];
    const failedSave = t.mock.method(note, "save", async () => {
        throw new Error("save failed");
    });
    await assert.rejects(adapter.rename("note.md", "moved.md"), /save failed/u);
    assert(await disk.stat("note.md"));
    assert.equal(await disk.stat("moved.md"), undefined);
    failedSave.mock.restore();
    const interrupted = t.mock.method(note, "save", async () => {
        if (openPath === "moved.md") throw new Error("destination save failed");
        await disk.write(openPath, { content: bytes(value) });
    });
    await assert.rejects(
        adapter.rename("note.md", "moved.md"),
        /destination save failed/u
    );
    assert.equal(
        text((await disk.read("moved.md"))!.content),
        "edited before rename"
    );
    interrupted.mock.restore();
    assert.equal(text((await adapter.read("moved.md"))!.content), value);
    assert.equal(value, "edited before rename while moving");
    assert.equal(text((await disk.read("moved.md"))!.content), value);
    assert.equal(await adapter.read("note.md"), undefined);
});

test("a remote edit stays pending until Obsidian saves, even after switching tabs", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-save-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const disk = new NodeFileSystemOperations(root);
    await disk.write("note.md", { content: bytes("old") });
    const saving = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let value = "old";
    let open = true;
    const editor = {
        getValue: () => value,
        setValue: (next: string) => {
            value = next;
        },
        listSelections: () => []
    } as unknown as Editor;
    const note = {
        editor,
        save: async () => {
            saving.resolve();
            await resume.promise;
            await disk.write("note.md", { content: bytes(value) });
        },
        rename: async () => assert.fail("unexpected rename")
    };
    const adapter = new ObsidianFileSystemOperations(disk, (file) =>
        open && file === "note.md" ? note : undefined
    );
    let applied = false;
    const update = adapter
        .atomicUpdateText("note.md", () => ({ text: "peer edit", cursors: [] }))
        .then(() => {
            applied = true;
        });
    await saving.promise;
    open = false;
    assert.equal(applied, false);
    assert.equal(text((await disk.read("note.md"))!.content), "old");
    resume.resolve();
    await update;
    assert.equal(text((await adapter.read("note.md"))!.content), "peer edit");
});

test("an open LF editor preserves CRLF file content and serialized cursor offsets", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-crlf-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const disk = new NodeFileSystemOperations(root);
    await disk.write("note.md", { content: bytes("a\r\nb") });
    let value = "a\nb";
    const end = { line: 1, ch: 1 };
    const note = {
        editor: {
            getValue: () => value,
            setValue: (next: string) => {
                value = next.replaceAll("\r\n", "\n");
            },
            listSelections: () => [{ anchor: end, head: end }],
            setSelections: (positions: EditorSelection[]) =>
                assert.deepEqual(positions, [{ anchor: end, head: end }])
        } as unknown as Editor,
        save: async () => disk.write("note.md", { content: bytes(value) }),
        rename: async () => assert.fail("unexpected rename")
    };
    const adapter = new ObsidianFileSystemOperations(disk, () => note);
    await adapter.atomicUpdateText("note.md", ({ text: saved, cursors }) => {
        assert.equal(saved, "a\r\nb");
        assert.deepEqual(
            cursors.map((cursor) => cursor.position),
            [4, 4]
        );
        return { text: "A\r\nb", cursors };
    });
    assert.equal(text((await adapter.read("note.md"))!.content), "A\r\nb");
});

test("a desktop scan prunes ignored folders before inspecting their contents", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-ignore-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const plugins = path.join(root, ".obsidian", "plugins");
    await fs.mkdir(plugins, { recursive: true });
    await fs.symlink(root, path.join(plugins, "dev-plugin"), "junction");
    const adapter = new ObsidianFileSystemOperations(
        new NodeFileSystemOperations(root),
        () => undefined
    );
    await adapter.write("note.md", { content: bytes("visible") });
    assert.deepEqual(
        await adapter.listFilesRecursively(
            "",
            createIgnoreMatcher([".obsidian/**"])
        ),
        ["note.md"]
    );
});

// A storage host with Obsidian's documented semantics: writes replace, copies
// reject existing destinations. No runtime Obsidian module is needed in Node.
async function mobile(root: string) {
    const disk = new NodeFileSystemOperations(root);
    const host = {
        stat: async (p: string) => {
            const entry = await disk.stat(p);
            return entry
                ? {
                      type: entry.kind === FileKind.File ? "file" : "folder",
                      size: entry.size,
                      mtime: 1,
                      ctime: 1
                  }
                : null;
        },
        exists: async (p: string) => (await disk.stat(p)) !== undefined,
        readBinary: async (p: string) =>
            new Uint8Array((await disk.read(p))!.content).buffer,
        writeBinary: async (p: string, content: ArrayBuffer) =>
            fs.writeFile(path.join(root, p), new Uint8Array(content)),
        process: async (p: string, updater: (text: string) => string) =>
            disk.atomicUpdateText(p, ({ text }) => ({
                text: updater(text),
                cursors: []
            })),
        copy: async (from: string, to: string) =>
            fs.copyFile(
                path.join(root, from),
                path.join(root, to),
                constants.COPYFILE_EXCL
            ),
        mkdir: async (p: string) => disk.createDirectory(p),
        remove: async (p: string) => disk.deleteFile(p),
        rmdir: async (p: string) => fs.rmdir(path.join(root, p)),
        list: async (p: string) => {
            const entries = await fs.readdir(path.join(root, p), {
                withFileTypes: true
            });
            return {
                files: entries
                    .filter((e) => e.isFile())
                    .map((e) => (p ? `${p}/${e.name}` : e.name)),
                folders: entries
                    .filter((e) => e.isDirectory())
                    .map((e) => (p ? `${p}/${e.name}` : e.name))
            };
        }
    } as unknown as DataAdapter;
    return { adapter: new MobileFileSystemOperations(host), host };
}

for (const platform of ["desktop", "mobile"] as const) {
    test(`${platform} Obsidian moves preserve occupied destinations`, async (t) => {
        const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-move-"));
        t.after(async () => fs.rm(root, { recursive: true, force: true }));
        const disk =
            platform === "desktop"
                ? new NodeFileSystemOperations(root)
                : (await mobile(root)).adapter;
        const adapter = new ObsidianFileSystemOperations(disk, () => undefined);
        await adapter.write("note.md", { content: bytes("LOCAL DOCUMENT") });
        await adapter.write("moved.md", { content: bytes("OCCUPIED") });
        await assert.rejects(adapter.rename("note.md", "moved.md"));
        assert.equal(
            text((await adapter.read("note.md"))!.content),
            "LOCAL DOCUMENT"
        );
        assert.equal(
            text((await adapter.read("moved.md"))!.content),
            "OCCUPIED"
        );
    });
}

test("mobile updates files directly and moves preserve occupied destinations", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const { adapter } = await mobile(root);
    await adapter.createDirectory("folder/nested");
    await adapter.write("folder/note.md", { content: bytes("first") });
    await adapter.write("folder/note.md", { content: bytes("second") });
    assert.equal(
        await adapter.atomicUpdateText("folder/note.md", ({ text }) => {
            assert.equal(text, "second");
            return { text: `${text} updated`, cursors: [] };
        }),
        "second updated"
    );
    const original = (await adapter.read("folder/note.md"))!;
    await adapter.write("destination.md", { content: bytes("occupied") });
    await assert.rejects(adapter.rename("folder/note.md", "destination.md"));
    assert.deepEqual(await adapter.read("folder/note.md"), original);
    assert.equal(
        text((await adapter.read("destination.md"))!.content),
        "occupied"
    );
    assert.equal(await adapter.removeEmptyDirectory("folder"), false);
    await adapter.rename("folder/note.md", "moved.md");
    assert.deepEqual(await adapter.read("moved.md"), original);
    assert.equal(await adapter.removeEmptyDirectory("folder/nested"), true);
    assert.equal(await adapter.removeEmptyDirectory("folder"), true);
    assert.equal(await adapter.stat("folder"), undefined);
    assert.equal(await adapter.stat(".vault-link-sync"), undefined);
    await assert.rejects(
        adapter.write("../escape", { content: bytes("bad") }),
        /Unsafe/
    );
});

test("mobile scans propagate storage errors and snapshots reject read races", async (t) => {
    const root = await fs.mkdtemp(
        path.join(tmpdir(), "vaultlink-mobile-read-")
    );
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const { adapter, host } = await mobile(root);
    await adapter.write("note.md", { content: bytes("before") });
    const read = host.readBinary.bind(host);
    t.mock.method(host, "readBinary", async (p: string) => {
        const content = await read(p);
        await fs.writeFile(path.join(root, p), "changed length");
        return content;
    });
    await assert.rejects(adapter.read("note.md"), /changed during read/);
    t.mock.method(host, "list", async () => {
        throw new Error("storage unavailable");
    });
    await assert.rejects(adapter.listFilesRecursively(), /storage unavailable/);
});

test("a guarded replacement observes typing during the editor lookup", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-guard-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const disk = new NodeFileSystemOperations(root);
    await disk.write("note.md", { content: bytes("base") });
    let value = "base";
    const editor = {
        getValue: () => value,
        setValue: (next: string) => {
            value = next;
        },
        listSelections: () => []
    } as unknown as Editor;
    const adapter = new ObsidianFileSystemOperations(disk, () => ({
        editor,
        save: async () => disk.write("note.md", { content: bytes(value) }),
        rename: async () => {}
    }));
    const stat = disk.stat.bind(disk);
    t.mock.method(disk, "stat", async (file: string) => {
        value = "typed during lookup";
        return stat(file);
    });
    await assert.rejects(
        adapter.writeIfUnchanged("note.md", bytes("base"), {
            content: bytes("peer edit")
        }),
        (error: Error) => error.message === "note.md"
    );
    assert.equal(value, "typed during lookup");
    assert.equal(text((await disk.read("note.md"))!.content), "base");
});
