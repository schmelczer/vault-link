/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- The test host implements the Obsidian APIs exercised by these tests. */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { App, PluginManifest } from "obsidian";
import {
    incrementalPersistence,
    type MetadataPersistenceProvider,
    type StoredClient
} from "sync-client";
import { EditorState } from "@codemirror/state";
import type { ViewUpdate } from "@codemirror/view";
import { editorInfoField } from "../test-support/obsidian-host";

const hostUrl = pathToFileURL(
    require.resolve("../test-support/obsidian-host")
).href;

const host = registerHooks({
    resolve(specifier, context, next) {
        return specifier === "obsidian" || specifier.endsWith(".scss")
            ? { url: hostUrl, shortCircuit: true }
            : next(specifier, context);
    }
});

after(() => {
    host.deregister();
});

test("ignore defaults respect removals on reload and protect a moved config folder", async () => {
    const { pluginPersistence } = await import("./vault-link-plugin");
    let stored: StoredClient | undefined = undefined;
    const disk: MetadataPersistenceProvider = {
        load: async () => stored,
        save: async (value) => {
            stored = value;
        }
    };
    const open = (dir: string): MetadataPersistenceProvider =>
        pluginPersistence(disk, dir + "/plugins/vault-link/data.json", dir);
    const first = open(".obsidian");

    assert.deepEqual((await first.load())?.settings?.ignorePatterns, [
        ".obsidian/**",
        ".git/**",
        ".trash/**",
        "**/.DS_Store"
    ]);

    await first.save({ settings: { ignorePatterns: [] } });

    assert.deepEqual(
        (await open(".obsidian").load())?.settings?.ignorePatterns,
        []
    );
    assert.deepEqual((await open(".custom").load())?.settings?.ignorePatterns, [
        ".custom/**"
    ]);
});

test("the plugin forwards changed IDs and config metadata through a log replay", async () => {
    const { pluginPersistence } = await import("./vault-link-plugin");

    let snapshot: StoredClient | undefined = undefined;
    let log = "";
    let snapshots = 0;

    function open(): MetadataPersistenceProvider {
        const store = incrementalPersistence(
            {
                load: async () => structuredClone(snapshot),
                save: async (data): Promise<void> => {
                    snapshots++;
                    snapshot = structuredClone(data);
                }
            },
            {
                read: async () => log,
                start: async (_slot, line): Promise<void> => {
                    log = line;
                },
                append: async (_slot, _size, line): Promise<void> => {
                    log += line;
                }
            }
        );

        return pluginPersistence(
            store,
            ".custom/plugins/vault-link/data.json",
            ".custom"
        );
    }

    const settings = { ignorePatterns: [".custom/**"], token: "keep-private" };
    const sync = { vaultKey: "v", docs: {}, remoteDocs: {} };
    const edited = { ...sync, docs: { a: { path: "new.md" } } };

    await open().save({ sync, settings });
    const reopened = open();
    await reopened.load();
    await reopened.save({ sync: edited, settings }, new Set(["a"]));

    assert.equal(snapshots, 1);
    assert.ok(!log.includes(settings.token));
    assert.deepEqual(await open().load(), {
        sync: edited,
        settings,
        configDir: ".custom"
    });
});

test("unloading cancels queued startup and disposes a client created after unload", async () => {
    const { default: VaultLink } = await import("./vault-link-plugin");

    for (const layoutWasReady of [false, true]) {
        let ready: () => Promise<void> = () =>
            assert.fail("missing layout callback");

        const workspace = {
            onLayoutReady: (callback: typeof ready): void => {
                ready = callback;
            }
        };

        const plugin = new VaultLink(
            { workspace } as unknown as App,
            {} as PluginManifest
        );
        const created = Promise.withResolvers<undefined>();
        let creates = 0;
        let destroys = 0;

        Object.assign(plugin, {
            createSyncClient: async () => {
                creates++;
                await created.promise;

                return {
                    start: (): never => assert.fail("started after unload"),
                    destroy: (): void => {
                        destroys++;
                    }
                };
            },
            registerObsidianExtensions: () =>
                assert.fail("registered after unload")
        });

        await plugin.onload();

        const pending = layoutWasReady ? ready() : undefined;
        plugin.unload();
        created.resolve(undefined);

        await (pending ?? ready());

        assert.equal(creates, layoutWasReady ? 1 : 0);
        assert.equal(destroys, creates);
    }
});

test("remote selections map once per split, survive stale updates and clear on disconnect", async () => {
    const { remoteCursors, refreshCursors } = await import(
        "./views/cursors/remote-cursors-plugin"
    );
    const peer = {
        deviceId: "remote",
        userName: "user",
        isOutdated: false,
        documentsWithCursors: [
            {
                documentId: "doc-b",
                relativePath: "B.md",
                vaultUpdateId: 1,
                cursors: [{ start: 4, end: 5 }]
            }
        ]
    };
    const clients = [peer];
    const field = remoteCursors(() => clients);

    function split(path: string): EditorState {
        return EditorState.create({
            doc: "hello there",
            extensions: [
                editorInfoField.init(() => ({ file: { path } })),
                field
            ]
        });
    }

    function selection(state: EditorState): number[] | undefined {
        const mark = state.field(field).devices.get("remote")?.iter();
        return mark?.value ? [mark.from, mark.to] : undefined;
    }

    const first = split("B.md");
    const second = split("B.md");
    const other = split("A.md");
    const edit = { changes: { from: 0, insert: "xxx" } };
    const changed = first.update(edit).state;

    assert.deepEqual(selection(changed), [7, 8]);
    assert.deepEqual(selection(second), [4, 5]);
    assert.equal(selection(other.update(edit).state), undefined);
    assert.deepEqual(selection(second.update(edit).state), [7, 8]);

    peer.isOutdated = true;
    const refresh = { effects: refreshCursors.of(null) };
    const stale = changed.update(refresh).state;

    assert.deepEqual(selection(stale), [7, 8]);

    clients.pop();

    assert.equal(selection(stale.update(refresh).state), undefined);
});

test("explorer badges group users by exact path and ancestors", async () => {
    const { usersByPath } = await import("./views/cursors/file-explorer");
    const documentsWithCursors = ["notes-old/a.md", "notes-old/b.md"].map(
        (relativePath) => ({
            relativePath,
            documentId: relativePath,
            vaultUpdateId: 1,
            cursors: [{ start: 1, end: 1 }]
        })
    );

    const users = usersByPath(
        ["phone", "desktop"].map((deviceId) => ({
            userName: "Alice",
            deviceId,
            isOutdated: false,
            documentsWithCursors
        }))
    );

    assert.equal(users.has("notes"), false);
    assert.deepEqual(users.get("notes-old"), new Set(["Alice"]));
    assert.equal(users.size, 3);
});

test("local cursor and badge updates follow the focused split and stop on unload", async (context) => {
    const { default: VaultLink } = await import("./vault-link-plugin");
    const { registerEditorSync } = await import("./views/editor-sync");
    const { DocumentSyncStatus } = await import("sync-client");
    context.mock.timers.enable({ apis: ["setTimeout"] });

    const events = { on: (): void => undefined };
    const plugin = new VaultLink(
        { workspace: events, vault: events } as unknown as App,
        {} as PluginManifest
    );

    interface Extension {
        create: (view: unknown) => {
            update: (update: Partial<ViewUpdate>) => void;
            destroy: () => void;
        };
    }

    const extensions: Extension[] = [];
    Object.assign(plugin, {
        registerEvent: () => undefined,
        registerEditorExtension: (extension: Extension): void => {
            extensions.push(extension);
        }
    });

    const refresh = new Set<() => void>();
    const changes = {
        add(callback: () => void): () => void {
            refresh.add(callback);

            return () => {
                refresh.delete(callback);
            };
        }
    };

    const sent: unknown[] = [];
    let syncing = true;

    registerEditorSync(plugin, {
        onRemoteCursorsUpdated: changes,
        onSettingsChanged: changes,
        onSyncStateChanged: changes,
        onSyncAttemptStatusChanged: changes,
        getDocumentSyncingStatus: () =>
            syncing
                ? DocumentSyncStatus.SYNCING
                : DocumentSyncStatus.UP_TO_DATE,
        updateLocalCursors: (value: unknown) => {
            sent.push(value);
        }
    } as unknown as Parameters<typeof registerEditorSync>[1]);

    function split(
        from: number,
        hasFocus: boolean
    ): {
        icon: { dataset: { icon: string } };
        range: { from: number; to: number };
        editor: ReturnType<Extension["create"]>;
    } {
        const icon = { dataset: { icon: "" } };
        const badge = {
            createSpan: (): void => undefined,
            createDiv: (): typeof icon => icon,
            classList: { toggle: (): void => undefined },
            remove: (): void => undefined
        };
        const range = { from, to: from + 1 };
        const file = { path: "note.md" };
        const view = {
            hasFocus,
            dom: { createDiv: (): typeof badge => badge },
            state: {
                field: (): { file: typeof file } => ({ file }),
                selection: { ranges: [range] }
            }
        };

        const [extension] = extensions;
        assert.ok(extension);

        return { icon, range, editor: extension.create(view) };
    }

    const first = split(2, false);
    const second = split(7, true);
    context.mock.timers.tick(50);

    assert.deepEqual(sent, [{ "note.md": [{ start: 7, end: 8 }] }]);
    assert.equal(first.icon.dataset.icon, "loader");
    assert.equal(second.icon.dataset.icon, "loader");

    syncing = false;
    refresh.forEach((update) => {
        update();
    });
    context.mock.timers.tick(1_000);

    assert.equal(first.icon.dataset.icon, "circle-check");
    assert.equal(second.icon.dataset.icon, "circle-check");
    assert.equal(sent.length, 1);

    second.range.to = 12;
    second.editor.update({ selectionSet: true });
    context.mock.timers.tick(50);

    assert.deepEqual(sent.at(-1), { "note.md": [{ start: 7, end: 12 }] });

    second.editor.destroy();
    context.mock.timers.tick(50);

    assert.deepEqual(sent.at(-1), { "note.md": [{ start: 2, end: 3 }] });

    first.editor.destroy();
    plugin.unload();
    context.mock.timers.tick(50);

    assert.equal(sent.length, 3);
    assert.equal(refresh.size, 0);
});
