import { DEFAULT_SETTINGS } from "sync-client";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { ClientPersistence } from "./client-persistence";
import type { StoredClient } from "sync-client";

test("CLI persistence retains the whole record and reports unreadable metadata", async (t) => {
    const directory = await fs.mkdtemp(
        path.join(tmpdir(), "vaultlink-metadata-")
    );
    t.after(async () => fs.rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, "state.json");
    const store = new ClientPersistence(file, { token: "current-token" });
    assert.deepEqual(await store.load(), {
        settings: { token: "current-token" }
    });
    const record: StoredClient = {
        settings: { token: "old-token", vaultName: "vault" },
        sync: {
            vaultKey: "vault",
            headEventId: 12,
            stateTag: "12:incarnation",
            remoteDocs: {
                doc1: {
                    path: "note.md",
                    version: 12,
                    contentVersion: 7,
                    contentSize: 3
                }
            },
            docs: {
                doc1: {
                    path: "note.md",
                    basePath: "note.md",
                    baseVersion: 12,
                    observedHash: "abc",
                    baseContent: { version: 7, hash: "def" }
                }
            },
            inFlight: {
                doc1: {
                    requestId: "retry",
                    parentVersion: 12,
                    path: "note.md",
                    hash: "abc"
                }
            }
        }
    };
    await store.save(record);
    assert.deepEqual(await store.load(), {
        ...record,
        settings: { ...record.settings, token: "current-token" }
    });
    await fs.writeFile(file, "{truncated");
    await assert.rejects(store.load(), SyntaxError);
    await fs.rm(file);
    await fs.mkdir(file);
    await assert.rejects(store.load(), /EISDIR/);
});

for (const afterReplacement of [false, true]) {
    test(`failed metadata save ${afterReplacement ? "after" : "before"} replacement leaves a complete record`, async (t) => {
        const directory = await fs.mkdtemp(
            path.join(tmpdir(), "vaultlink-save-")
        );
        t.after(async () => fs.rm(directory, { recursive: true, force: true }));
        const store = new ClientPersistence(
            path.join(directory, "state.json"),
            {}
        );
        const old: StoredClient = {
            sync: {
                vaultKey: "v",
                headEventId: 1,
                stateTag: "1:old",
                remoteDocs: {},
                docs: {}
            }
        };
        const next: StoredClient = {
            sync: {
                vaultKey: "v",
                headEventId: 1,
                stateTag: "1:old",
                remoteDocs: {},
                docs: {
                    doc1: { path: "note.md", observedHash: "abc" }
                }
            }
        };
        await store.save(old);
        const { rename } = fs;
        t.mock.method(
            fs,
            "rename",
            async (...args: Parameters<typeof fs.rename>) => {
                if (afterReplacement) await rename(...args);
                throw new Error("interrupted replacement");
            }
        );
        await assert.rejects(store.save(next), /interrupted replacement/);
        assert.deepEqual(await store.load(), {
            ...(afterReplacement ? next : old),
            settings: {}
        });
        assert.deepEqual(await fs.readdir(directory), ["state.json"]);
    });
}

test("CLI upgrades the legacy checkpoint and keeps runtime credentials out of data.json", async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "vaultlink-upgrade-"));
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    const sync = {
        vaultKey: "vault",
        stateTag: "checkpoint",
        headEventId: 7,
        remoteDocs: {},
        docs: {}
    };
    await fs.writeFile(
        path.join(root, "sync-data.json"),
        JSON.stringify({ settings: { token: "old" }, sync })
    );
    const settings = { ...DEFAULT_SETTINGS, token: "runtime-token" };
    const disk = await ClientPersistence.openCli(root, settings);
    assert.deepEqual(await disk.load(), { settings, sync });
    assert.deepEqual(await fs.readdir(root), ["data.json"]);
    const state = path.join(root, "data.json");
    assert.deepEqual(JSON.parse(await fs.readFile(state, "utf8")), {
        settings: {},
        sync
    });
    await disk.save({ sync, settings });
    assert.equal(
        JSON.parse(await fs.readFile(state, "utf8")).settings.token,
        undefined
    );
    assert.equal(
        (await (await ClientPersistence.openCli(root, settings)).load()).sync
            ?.headEventId,
        7
    );
});
