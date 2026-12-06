import { FileKind } from "sync-client";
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
    const adapter = new ObsidianFileSystemOperations(disk, () => ({
        path: "note.md",
        editor
    }));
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
    assert.deepEqual(selections, [
        { anchor: { line: 0, ch: 7 }, head: { line: 0, ch: 9 } }
    ]);
    value = "edited before rename";
    selections = [{ anchor: { line: 0, ch: 1 }, head: { line: 0, ch: 4 } }];
    await adapter.rename("note.md", "moved.md");
    assert.equal(text((await disk.read("moved.md"))!.content), value);
    assert.equal(await adapter.read("note.md"), undefined);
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
