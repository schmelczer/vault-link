/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- The test host implements the Obsidian APIs exercised by these tests. */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { App, PluginManifest } from "obsidian";
import { EditorState } from "@codemirror/state";
import type { ViewUpdate } from "@codemirror/view";
import { MarkdownView } from "../test-support/obsidian-host";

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

test("remote selections map once in each split and stay fixed in other notes", async () => {
    const { RemoteCursorsPluginValue } = await import(
        "./views/cursors/remote-cursors-plugin"
    );
    const initial = EditorState.create({ doc: "hello there" });
    const views = ["A.md", "B.md", "B.md"].map((path) =>
        Object.assign(new MarkdownView(), {
            file: { path },
            editor: { cm: { dispatch: () => undefined } }
        })
    );
    const leaves = views.map((view) => ({ view }));
    const workspace = {
        getLeavesOfType: (): typeof leaves => leaves
    };
    const app = { workspace } as unknown as App;

    RemoteCursorsPluginValue.setCursors(
        [
            {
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
            }
        ],
        app
    );

    const plugins = views.map(() => new RemoteCursorsPluginValue());

    function update(index: number, insert = ""): [number, number] | undefined {
        const tx = initial.update({ changes: { from: 0, insert } });

        const plugin = plugins[index];
        const view = views[index];
        assert.ok(plugin && view);

        plugin.update({
            view: view.editor.cm,
            startState: initial,
            state: tx.state,
            changes: tx.changes
        } as unknown as ViewUpdate);

        const mark = plugin.decorations.iter();
        return mark.value ? [mark.from, mark.to] : undefined;
    }

    assert.deepEqual(update(1), [4, 5]);
    assert.deepEqual(update(2), [4, 5]);
    assert.equal(update(0, "xxx"), undefined);
    assert.deepEqual(update(1), [4, 5]);
    assert.deepEqual(update(1, "xxx"), [7, 8]);
    assert.deepEqual(update(2, "xxx"), [7, 8]);

    RemoteCursorsPluginValue.setCursors([], app);
});
