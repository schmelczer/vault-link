import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { ClientPersistence } from "./client-persistence";
import { LocalEventType, type StoredClient } from "sync-client";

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
            cursor: 12,
            historyCheckpoint: "12:incarnation",
            remoteManifest: { fileManifestId: 0, entries: {} },
            directories: [],
            docs: {},
            pendingEvents: [
                {
                    type: LocalEventType.Delete,
                    path: "removed.md",
                    changeId: "queued"
                }
            ]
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
                historyCheckpoint: "1:old",
                remoteManifest: { fileManifestId: 0, entries: {} },
                directories: [],
                docs: {}
            }
        };
        const next: StoredClient = {
            sync: {
                vaultKey: "v",
                historyCheckpoint: "1:old",
                remoteManifest: { fileManifestId: 0, entries: {} },
                directories: [],
                docs: {},
                pendingEvents: [
                    {
                        type: LocalEventType.Delete,
                        path: "note.md",
                        changeId: "new"
                    }
                ]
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
