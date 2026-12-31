/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- The test host implements the Obsidian APIs exercised by these tests. */
import {
    contentHash,
    createIgnoreMatcher,
    fileRecovery,
    FileKind,
    LocalChangesDuringReconciliation
} from "sync-client";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type { DataAdapter, Editor, EditorSelection } from "obsidian";
import { NodeFileSystemOperations } from "sync-client/node";
import { applyFilePlan } from "../../sync-client/src/file-operations/file-apply";
import { ClientStore } from "../../sync-client/src/persistence/store";
import { scanLocal } from "../../sync-client/src/sync-operations/local-scan";
import { pendingUpload } from "../../sync-client/src/sync-operations/upload";
import {
    fileFixture,
    MemoryPersistence,
    vaultDoc
} from "../../sync-client/test/test-helpers";
import {
    ObsidianFileSystemOperations,
    type OpenNote
} from "./obsidian-file-system";
import { MobileFileSystemOperations } from "./mobile-file-system";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const decode = (content: Uint8Array): string =>
    new TextDecoder().decode(content);

function present<T>(value: T | undefined): T {
    assert.ok(value !== undefined, "Expected the entry to exist");
    return value;
}

test("Obsidian snapshots include unsaved editor text and restore merged selections", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-editor-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const disk = new NodeFileSystemOperations(root);
    await disk.write("note.md", { content: bytes("saved") });

    let value = "unsaved\ntext";
    let selections: EditorSelection[] = [
        { anchor: { line: 0, ch: 2 }, head: { line: 1, ch: 3 } }
    ];

    const editor: OpenNote["editor"] = {
        getValue: () => value,
        listSelections: () => selections,
        setValue: (next: string) => {
            value = next;
        },
        setSelections: (next: EditorSelection[]) => {
            selections = next;
        }
    };

    let openPath = "note.md";

    const note = {
        editor,
        save: async (): Promise<void> =>
            disk.write(openPath, { content: bytes(value) }),
        rename: async (to: string): Promise<void> => {
            await disk.rename(openPath, to);
            openPath = to;
            value += " while moving";
        }
    };

    const adapter = ObsidianFileSystemOperations.create(disk, (file) =>
        file === openPath ? note : undefined
    );
    const diskReads = t.mock.method(disk, "read");
    const saves = t.mock.method(note, "save");

    const listing = await adapter.listFilesRecursively();
    const snapshot = await adapter.read("note.md");

    assert.deepEqual(listing.files, [{ path: "note.md" }]);
    assert.equal(diskReads.mock.callCount(), 0);
    assert.equal(saves.mock.callCount(), 0);

    diskReads.mock.restore();
    saves.mock.restore();

    assert.equal(decode(present(await disk.read("note.md")).content), "saved");
    assert.ok(snapshot);
    assert.equal(decode(snapshot.content), value);
    assert.deepEqual(snapshot.cursors, [
        { id: 0, position: 2 },
        { id: 1, position: 11 }
    ]);

    const activeStat = present(await adapter.stat("note.md"));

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
    assert.equal(decode(present(await disk.read("note.md")).content), value);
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
    assert.equal(decode(present(await disk.read("note.md")).content), updated);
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
        if (openPath === "moved.md") {
            throw new Error("destination save failed");
        }

        await disk.write(openPath, { content: bytes(value) });
    });

    await assert.rejects(
        adapter.rename("note.md", "moved.md"),
        /destination save failed/u
    );
    assert.equal(
        decode(present(await disk.read("moved.md")).content),
        "edited before rename"
    );

    interrupted.mock.restore();

    assert.equal(
        decode(present(await adapter.read("moved.md")).content),
        value
    );
    assert.equal(value, "edited before rename while moving");
    assert.equal(
        decode(present(await disk.read("moved.md")).content),
        "edited before rename"
    );
    assert.equal(await adapter.read("note.md"), undefined);
});

test("a remote edit stays pending until Obsidian saves, even after switching tabs", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-save-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const disk = new NodeFileSystemOperations(root);
    await disk.write("note.md", { content: bytes("old") });

    const saving = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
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
        save: async (): Promise<void> => {
            saving.resolve(undefined);
            await resume.promise;
            await disk.write("note.md", { content: bytes(value) });
        },
        rename: async (): Promise<never> => assert.fail("unexpected rename")
    };

    const adapter = ObsidianFileSystemOperations.create(disk, (file) =>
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
    assert.equal(decode(present(await disk.read("note.md")).content), "old");

    resume.resolve(undefined);
    await update;

    assert.equal(
        decode(present(await adapter.read("note.md")).content),
        "peer edit"
    );
});

test("an open LF editor preserves CRLF file content and serialized cursor offsets", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-crlf-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const disk = new NodeFileSystemOperations(root);
    await disk.write("note.md", { content: bytes("a\r\nb") });

    let value = "a\nb";
    let loadedText = "a\r\nb";
    const end = { line: 1, ch: 1 };

    const note: OpenNote = {
        get loadedText(): string {
            return loadedText;
        },

        editor: {
            getValue: () => value,
            setValue: (next: string) => {
                value = next.replaceAll("\r\n", "\n");
            },
            listSelections: () => [{ anchor: end, head: end }],
            setSelections: (positions: EditorSelection[]) => {
                assert.deepEqual(positions, [{ anchor: end, head: end }]);
            }
        },
        save: async (): Promise<void> => {
            loadedText = value;
            await disk.write("note.md", { content: bytes(value) });
        },
        rename: async (): Promise<never> => assert.fail("unexpected rename")
    };

    const adapter = ObsidianFileSystemOperations.create(disk, () => note);

    await adapter.atomicUpdateText("note.md", ({ text: saved, cursors }) => {
        assert.equal(saved, "a\r\nb");
        assert.deepEqual(
            cursors.map((cursor) => cursor.position),
            [4, 4]
        );

        return { text: "A\r\nb", cursors };
    });

    assert.equal(
        decode(present(await adapter.read("note.md")).content),
        "A\r\nb"
    );
    assert.equal((await adapter.stat("note.md"))?.size, 4);

    // Another host save can change the serialized representation of this buffer.
    loadedText = "A\r\nb";

    await adapter.atomicUpdateText("note.md", ({ cursors }) => ({
        text: "A\nb",
        cursors: cursors.map((c) => ({ ...c, position: 3 }))
    }));

    assert.equal(
        decode(present(await adapter.read("note.md")).content),
        "A\nb"
    );

    value = "typed before save\nb";
    assert.equal(decode(present(await adapter.read("note.md")).content), value);
});

test("a desktop scan prunes ignored folders before inspecting their contents", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-ignore-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const plugins = path.join(root, ".obsidian", "plugins");
    await fs.mkdir(plugins, { recursive: true });
    await fs.symlink(root, path.join(plugins, "dev-plugin"), "junction");

    const adapter = ObsidianFileSystemOperations.create(
        new NodeFileSystemOperations(root),
        () => undefined
    );

    await adapter.write("note.md", { content: bytes("visible") });

    const { files } = await adapter.listFilesRecursively({
        skip: createIgnoreMatcher([".obsidian/**"])
    });

    assert.deepEqual(
        files.map((file) => file.path),
        ["note.md"]
    );
    assert.equal(files[0]?.stat?.size, "visible".length);
});

// A storage host with Obsidian's documented semantics: writes replace, copies
// reject existing destinations. No runtime Obsidian module is needed in Node.
async function mobile(
    root: string
): Promise<{ adapter: MobileFileSystemOperations; host: DataAdapter }> {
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
            new Uint8Array(present(await disk.read(p)).content).buffer,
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
        rename: async (from: string, to: string) =>
            fs.rename(path.join(root, from), path.join(root, to)),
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

test("the editor adapter exposes both rename recovery hooks only on desktop", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-recovery-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const ticket = crypto.randomUUID();
    const desktop = ObsidianFileSystemOperations.create(
        new NodeFileSystemOperations(root),
        () => undefined
    );
    const phone = ObsidianFileSystemOperations.create(
        (await mobile(root)).adapter,
        () => undefined
    );

    assert.equal(phone.recoverableRename, undefined);
    assert.equal(phone.finishRename, undefined);
    assert.ok(desktop.recoverableRename);

    await desktop.write("a.md", { content: bytes("note") });
    await desktop.recoverableRename("a.md", "b.md", ticket, false);

    const recovered = await desktop.recoverableRename(
        "a.md",
        "b.md",
        ticket,
        true
    );
    await desktop.finishRename("b.md", ticket);

    assert.equal(recovered, true);
    assert.deepEqual(await fs.readdir(root), ["b.md"]);
});

test("a mobile scan visits only included folders under the requested root", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const { adapter, host } = await mobile(root);
    await fs.mkdir(path.join(root, "notes", "private"), { recursive: true });
    await fs.mkdir(path.join(root, "notes", "public"));
    await fs.writeFile(path.join(root, "notes", "public", "note.md"), "text");
    const list = t.mock.method(host, "list");

    const listing = await adapter.listFilesRecursively({
        root: "notes",
        skip: createIgnoreMatcher(["notes/private/**"])
    });

    assert.deepEqual(listing.files, [{ path: "notes/public/note.md" }]);
    assert.deepEqual(
        list.mock.calls.map((call) => call.arguments[0]),
        ["notes", "notes/public"]
    );
});

for (const platform of ["desktop", "mobile"] as const) {
    test(`${platform} guarded writes and deletes preserve intervening edits`, async (t) => {
        const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-guards-"));
        t.after(async () => fs.rm(root, { recursive: true, force: true }));

        const disk =
            platform === "desktop"
                ? new NodeFileSystemOperations(root)
                : (await mobile(root)).adapter;
        const adapter = ObsidianFileSystemOperations.create(
            disk,
            () => undefined
        );
        const replacement = { content: bytes("replacement") };
        await adapter.writeIfUnchanged("note.md", undefined, {
            content: bytes("newer")
        });

        await assert.rejects(
            adapter.writeIfUnchanged("note.md", undefined, replacement),
            LocalChangesDuringReconciliation
        );
        await assert.rejects(
            adapter.writeIfUnchanged("note.md", bytes("older"), replacement),
            LocalChangesDuringReconciliation
        );
        await assert.rejects(
            adapter.deleteIfUnchanged("note.md", bytes("older")),
            LocalChangesDuringReconciliation
        );

        assert.equal(
            decode(present(await adapter.read("note.md")).content),
            "newer"
        );

        await adapter.writeIfUnchanged("note.md", bytes("newer"), replacement);
        await adapter.deleteIfUnchanged("note.md", replacement.content);

        assert.equal(await adapter.read("note.md"), undefined);
    });

    test(`${platform} Obsidian moves preserve occupied destinations`, async (t) => {
        const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-move-"));
        t.after(async () => fs.rm(root, { recursive: true, force: true }));

        const disk =
            platform === "desktop"
                ? new NodeFileSystemOperations(root)
                : (await mobile(root)).adapter;
        const adapter = ObsidianFileSystemOperations.create(
            disk,
            () => undefined
        );

        await adapter.write("note.md", { content: bytes("LOCAL DOCUMENT") });
        await adapter.write("moved.md", { content: bytes("OCCUPIED") });

        await assert.rejects(adapter.rename("note.md", "moved.md"));
        assert.equal(
            decode(present(await adapter.read("note.md")).content),
            "LOCAL DOCUMENT"
        );
        assert.equal(
            decode(present(await adapter.read("moved.md")).content),
            "OCCUPIED"
        );
    });
}

for (const boundary of ["rename", "copy"] as const) {
    test(`mobile preserves a binary save during ${boundary}`, async (t) => {
        const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
        t.after(async () => fs.rm(root, { recursive: true, force: true }));

        const { adapter, host } = await mobile(root);
        const original = bytes("before");
        const target = path.join(root, "image.bin");
        await fs.writeFile(target, original);

        const operation = host[boundary].bind(host);
        t.mock.method(host, boundary, async (from: string, to: string) => {
            await fs.writeFile(target, "latest");
            await operation(from, to);
        });

        await assert.rejects(
            adapter.writeIfUnchanged("image.bin", original, {
                content: bytes("remote")
            }),
            LocalChangesDuringReconciliation
        );

        assert.equal(await fs.readFile(target, "utf8"), "latest");

        const { files } = await new NodeFileSystemOperations(
            root
        ).listFilesRecursively({ readOnly: true });
        const siblings = files
            .map((file) => file.path)
            .filter((name) => name !== "image.bin");
        assert.equal(siblings.length, boundary === "copy" ? 1 : 0);

        for (const name of siblings) {
            assert.match(name, /^recovered-.*\.bin$/u);
            assert.equal(
                await fs.readFile(path.join(root, name), "utf8"),
                "before"
            );
        }
    });
}

for (const phase of ["captured", "published", "concurrent"] as const) {
    test(`mobile restart resolves a ${phase} binary replacement before inferring moves`, async (t) => {
        const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
        t.after(async () => fs.rm(root, { recursive: true, force: true }));
        const live = path.join(root, "live");
        const crash = path.join(root, "crash");
        await fs.mkdir(path.join(live, "files"), { recursive: true });
        const name = "files/note.bin";
        await fs.writeFile(path.join(live, name), "before");

        const { adapter, host } = await mobile(live);
        const copy = host.copy.bind(host);
        t.mock.method(host, "copy", async (from: string, to: string) => {
            if (phase === "published") {
                await copy(from, to);
            }

            // Freeze the exact storage image at the host call boundary.
            await fs.cp(live, crash, { recursive: true });

            if (phase !== "published") {
                await copy(from, to);
            }
        });

        await adapter.writeIfUnchanged(name, bytes("before"), {
            content: bytes("remote")
        });

        if (phase === "concurrent") {
            await fs.writeFile(path.join(crash, name), "latest");
        }

        const { adapter: restarted } = await mobile(crash);
        const directory = path.join(crash, "files");
        const interrupted = await fs.readdir(directory);

        await restarted.listFilesRecursively({ readOnly: true });

        assert.deepEqual(await fs.readdir(directory), interrupted);

        const first = await restarted.listFilesRecursively();
        const second = await restarted.listFilesRecursively();

        assert.deepEqual(first, second);
        const files = await fs.readdir(directory);
        assert.equal(files.length, phase === "concurrent" ? 2 : 1);
        const expected = {
            captured: "before",
            published: "remote",
            concurrent: "latest"
        };
        assert.equal(
            await fs.readFile(path.join(crash, name), "utf8"),
            expected[phase]
        );

        if (phase === "concurrent") {
            const saved = present(
                files.find((file) => file.startsWith("recovered-"))
            );
            assert.equal(
                await fs.readFile(path.join(directory, saved), "utf8"),
                "before"
            );
        }
    });
}

test("mobile recovers an edit when the host moves the file but loses the acknowledgement", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const { adapter, host } = await mobile(root);
    const target = path.join(root, "note.bin");
    await fs.writeFile(target, "before");

    const rename = host.rename.bind(host);
    t.mock.method(host, "rename", async (from: string, to: string) => {
        await fs.writeFile(target, "latest");
        await rename(from, to);
        throw new Error("Lost acknowledgement");
    });

    await assert.rejects(
        adapter.writeIfUnchanged("note.bin", bytes("before"), {
            content: bytes("remote")
        }),
        /Lost acknowledgement/u
    );

    assert.equal(await fs.readFile(target, "utf8"), "latest");
    assert.deepEqual(await fs.readdir(root), ["note.bin"]);
});

test("mobile notices a same-size save during cleanup of a binary replacement", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const { adapter, host } = await mobile(root);
    const target = path.join(root, "image.bin");
    await fs.writeFile(target, "before");

    const remove = host.remove.bind(host);
    t.mock.method(host, "remove", async (name: string) => {
        await remove(name);

        if (name.endsWith(".tmp")) {
            await fs.writeFile(target, "latest");
        }
    });

    await assert.rejects(
        adapter.writeIfUnchanged("image.bin", bytes("before"), {
            content: bytes("remote")
        }),
        LocalChangesDuringReconciliation
    );

    assert.equal(await fs.readFile(target, "utf8"), "latest");
    assert.deepEqual(await fs.readdir(root), ["image.bin"]);
});

test("a mobile revert during cleanup remains a pending edit against the verified download", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const { adapter, host } = await mobile(root);
    const disk = ObsidianFileSystemOperations.create(adapter, () => undefined);
    const persistence = new MemoryPersistence();
    const store = await ClientStore.load(persistence);
    const name = "note.bin";
    const original = fileFixture(
        disk,
        store,
        { a: vaultDoc("a", name, 1, "before") },
        { 1: bytes("before") }
    );

    await applyFilePlan(original.context, original.journal, original.manifest);
    await original.journal.commit();

    const remove = host.remove.bind(host);
    t.mock.method(host, "remove", async (file: string) => {
        await remove(file);

        if (file.startsWith("recovered-")) {
            await fs.writeFile(path.join(root, name), "before");
        }
    });
    const update = fileFixture(
        disk,
        store,
        { a: vaultDoc("a", name, 2, "remote") },
        { 2: bytes("remote") }
    );

    await assert.rejects(
        applyFilePlan(update.context, update.journal, update.manifest),
        LocalChangesDuringReconciliation
    );

    const restarted = await ClientStore.load(persistence);
    const { journal } = fileFixture(disk, restarted);
    await scanLocal(disk, journal, { verify: true });

    assert.equal(await fs.readFile(path.join(root, name), "utf8"), "before");
    assert.equal(journal.state.docs.a?.baseContent?.version, 2);
    assert.equal(journal.state.docs.a.publicationId, undefined);
    assert.equal(pendingUpload(journal.state, "a")?.kind, "write");
});

for (const suffix of [".data", ".json"]) {
    test(`a silently truncated recovery ${suffix} write cannot authorize replacement`, async (t) => {
        const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
        t.after(async () => fs.rm(root, { recursive: true, force: true }));
        const { adapter } = await mobile(root);
        await adapter.write("image.bin", { content: bytes("latest") });
        const recovery = fileRecovery(adapter);
        const write = adapter.writeIfUnchanged.bind(adapter);
        t.mock.method(
            adapter,
            "writeIfUnchanged",
            async (
                name: string,
                expected: Uint8Array | undefined,
                file: { content: Uint8Array }
            ) => {
                await write(name, expected, file);

                if (name.endsWith(suffix)) {
                    await fs.truncate(path.join(root, name), 1);
                }
            }
        );

        await assert.rejects(
            recovery.save({
                id: crypto.randomUUID(),
                hash: await contentHash(bytes("latest")),
                path: "image.bin",
                reason: "replace",
                timestamp: Date.now()
            }),
            /Could not verify/u
        );

        assert.deepEqual(await recovery.list(), []);
        assert.equal(
            await fs.readFile(path.join(root, "image.bin"), "utf8"),
            "latest"
        );
    });
}

test("mobile rejects short binary reads even when stat is unchanged", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const { adapter, host } = await mobile(root);
    const target = path.join(root, "note.bin");
    await fs.writeFile(target, "before");
    t.mock.method(host, "readBinary", async () => new ArrayBuffer(2));

    const info = await adapter.stat("note.bin");

    await assert.rejects(adapter.read("note.bin"), /changed during read/u);

    assert.equal(info?.fingerprint, undefined);
    assert.equal(await fs.readFile(target, "utf8"), "before");
});

test("mobile rechecks the destination after creating parent directories", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const { adapter, host } = await mobile(root);
    t.mock.method(host, "mkdir", async (folder: string) => {
        await fs.mkdir(path.join(root, folder));
        await fs.writeFile(
            path.join(root, folder, "new.bin"),
            "competing write"
        );
    });

    await assert.rejects(
        adapter.writeIfUnchanged("folder/new.bin", undefined, {
            content: bytes("replacement")
        }),
        LocalChangesDuringReconciliation
    );

    assert.equal(
        decode(present(await adapter.read("folder/new.bin")).content),
        "competing write"
    );
});

test("mobile checks existing parents once and tolerates a competing mkdir", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const { adapter, host } = await mobile(root);
    await fs.mkdir(path.join(root, "existing"));
    const stat = t.mock.method(host, "stat");

    t.mock.method(host, "mkdir", async (folder: string) => {
        if (folder === "existing/raced") {
            await fs.mkdir(path.join(root, folder));
        }

        throw new Error("mkdir failed");
    });

    await adapter.createDirectory("existing/raced");

    assert.deepEqual(
        stat.mock.calls.map(({ arguments: [folder] }) => folder),
        ["existing", "existing/raced", "existing/raced"]
    );
    await assert.rejects(adapter.createDirectory("missing"), /mkdir failed/u);
});

test("mobile folder moves preserve children and reject an occupied sibling", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const { adapter: disk } = await mobile(root);
    const adapter = ObsidianFileSystemOperations.create(disk, () => undefined);
    await disk.createDirectory("Notes/Empty");
    await disk.write("Notes/private", { content: bytes("local") });
    await disk.createDirectory("Taken");

    await assert.rejects(
        adapter.renameDirectory("Notes", "Taken"),
        LocalChangesDuringReconciliation
    );
    await adapter.renameDirectory("Notes", "Saved");

    assert.equal(await disk.stat("Notes"), undefined);
    assert.equal((await disk.stat("Saved/Empty"))?.kind, FileKind.Directory);
    assert.deepEqual(
        (await disk.read("Saved/private"))?.content,
        bytes("local")
    );
});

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

    const original = present(await adapter.read("folder/note.md"));
    await adapter.write("destination.md", { content: bytes("occupied") });

    await assert.rejects(adapter.rename("folder/note.md", "destination.md"));
    assert.deepEqual(await adapter.read("folder/note.md"), original);
    assert.equal(
        decode(present(await adapter.read("destination.md")).content),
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

test("a mobile move preserves an edit made at source removal", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-mobile-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const { adapter, host } = await mobile(root);
    await adapter.write("source.md", { content: bytes("first") });

    t.mock.method(host, "rename", async (from: string, to: string) => {
        await fs.writeFile(path.join(root, from), "unsent");
        await fs.rename(path.join(root, from), path.join(root, to));
        await fs.writeFile(path.join(root, from), "next edit");
    });

    await assert.rejects(
        adapter.rename("source.md", "destination.md"),
        LocalChangesDuringReconciliation
    );

    const names = await fs.readdir(root);
    const recovered = present(
        names.find((name) => name.startsWith("recovered-"))
    );
    assert.equal(
        await fs.readFile(path.join(root, recovered), "utf8"),
        "unsent"
    );
    assert.equal(
        await fs.readFile(path.join(root, "source.md"), "utf8"),
        "next edit"
    );
    assert.equal(
        await fs.readFile(path.join(root, "destination.md"), "utf8"),
        "first"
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
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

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

    const adapter = ObsidianFileSystemOperations.create(disk, () => ({
        editor,
        save: async (): Promise<void> =>
            disk.write("note.md", { content: bytes(value) }),
        rename: async (): Promise<void> => undefined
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
    assert.equal(decode(present(await disk.read("note.md")).content), "base");
});

test("opening a note during a disk read returns the editor text and selections", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-open-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const disk = new NodeFileSystemOperations(root);
    await disk.write("note.md", { content: bytes("stale disk") });

    const reading = Promise.withResolvers<undefined>();
    const complete = Promise.withResolvers<undefined>();
    const read = disk.read.bind(disk);

    t.mock.method(disk, "read", async (file: string) => {
        const snapshot = await read(file);
        reading.resolve(undefined);

        await complete.promise;
        return snapshot;
    });

    let open = false;
    const caret = { line: 1, ch: 1 };
    const note = {
        editor: {
            getValue: () => "typed 🌱\nx",
            listSelections: () => [{ anchor: caret, head: caret }]
        } as unknown as Editor,
        save: async (): Promise<never> =>
            assert.fail("snapshot saved the note"),
        rename: async (): Promise<never> =>
            assert.fail("snapshot moved the note")
    };
    const adapter = ObsidianFileSystemOperations.create(disk, () =>
        open ? note : undefined
    );
    const pending = adapter.read("note.md");

    await reading.promise;
    open = true;
    complete.resolve(undefined);

    const snapshot = await pending;

    assert.ok(snapshot);
    assert.equal(decode(snapshot.content), "typed 🌱\nx");
    assert.deepEqual(snapshot.cursors, [
        { id: 0, position: 10 },
        { id: 1, position: 10 }
    ]);
});

test("a guarded delete preserves typing while the previous editor save is pending", async (t) => {
    const root = await fs.mkdtemp(
        path.join(tmpdir(), "vaultlink-guard-delete-")
    );
    t.after(async () => fs.rm(root, { recursive: true, force: true }));

    const disk = new NodeFileSystemOperations(root);
    await disk.write("note.md", { content: bytes("base") });

    let live = "base";
    const saving = Promise.withResolvers<undefined>(),
        release = Promise.withResolvers<undefined>();

    const note = {
        editor: {
            getValue: () => live,
            listSelections: () => []
        } as unknown as Editor,
        save: async (): Promise<void> => {
            const snapshot = bytes(live);
            saving.resolve(undefined);

            await release.promise;
            await disk.write("note.md", { content: snapshot });
        },
        rename: async (): Promise<never> => assert.fail("unexpected move")
    };

    const adapter = ObsidianFileSystemOperations.create(disk, () => note);
    const deletion = adapter.deleteIfUnchanged("note.md", bytes("base"));

    await saving.promise;
    live = "typed during save";
    release.resolve(undefined);

    await assert.rejects(deletion, { message: "note.md" });
    assert.equal(decode(present(await disk.read("note.md")).content), "base");
    assert.equal(decode(present(await adapter.read("note.md")).content), live);
});
