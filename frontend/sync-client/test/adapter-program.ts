import { testId } from "./values";
import assert from "node:assert/strict";
import type { FileSystemOperations } from "../src/file-operations/filesystem-operations";
import type { MetadataPersistenceProvider } from "../src/persistence/store";
import { createEmptySyncState } from "../src/persistence/state";
import type { VaultSnapshot } from "../src/services/types/VaultSnapshot";
import { SyncClient } from "../src/sync-client";
import { memoryServer } from "./memory-server";
import {
    bytes,
    MemoryDisk,
    MemoryPersistence,
    MemoryWebSocket,
    vaultDoc
} from "./test-helpers";

// Keep the same schedules in every host and give each a fresh vault.
export const adapterSeeds = [37, 812, 0x9e3779b1];

interface Adapter {
    fs: FileSystemOperations;
    persistence: MetadataPersistenceProvider;
    edit?: (path: string, value: string) => Promise<void>;
    reopen?: () => Promise<Adapter>;
}

export async function compareAdapter(
    adapter: Adapter,
    seed: number
): Promise<void> {
    const reference = await runProgram(
        {
            fs: new MemoryDisk(),
            persistence: new MemoryPersistence()
        },
        seed
    );

    const actual = await runProgram(adapter, seed);

    assert.deepEqual(
        actual,
        reference,
        "adapter diverged from memory at seed " + seed
    );
}

async function runProgram(adapter: Adapter, seed: number): Promise<string[]> {
    let state = seed;
    const choose = (n: number): number => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;

        return Math.floor((state / 2 ** 32) * n);
    };

    const path = "entry.md";
    const id = testId("original");
    const contents = ["", "Start\n\nA repeated line.\n\nEnd"];
    const published: string[] = [];

    function contentAt(version: number): string {
        const content = contents[version];

        assert(
            content !== undefined,
            "Missing contents for version " + version
        );

        return content;
    }

    let snapshot: VaultSnapshot = {
        headEventId: 1,
        stateTag: "1:base",
        documents: [vaultDoc(id, path, 1, contentAt(1))]
    };

    let loseReply = false;
    const transport = memoryServer(createEmptySyncState("test"), {
        getVaultSnapshot: async () => snapshot,
        getDocumentVersionContent: async ({ vaultUpdateId }) =>
            bytes(contentAt(vaultUpdateId)),
        afterPut(reply, content) {
            if (reply.type !== "Accepted" || !content) {
                return;
            }

            const text = new TextDecoder().decode(content);
            contents[reply.document.version] = text;
            published.push(text);
            snapshot = {
                headEventId: reply.document.version,
                stateTag: reply.stateTag,
                documents: [reply.document]
            };

            if (loseReply) {
                loseReply = false;
                throw Error("reply interrupted after commit");
            }
        }
    });

    async function start(): Promise<SyncClient> {
        const client = await SyncClient.create({
            fs: adapter.fs,
            persistence: adapter.persistence,
            webSocket: MemoryWebSocket,
            transport
        });

        await client.setSettings({
            remoteUri: "http://test",
            isSyncEnabled: true
        });
        await client.start();

        return client;
    }

    let client = await start();

    try {
        for (let i = 0; i < 8; i++) {
            const base = contentAt(snapshot.headEventId);
            const prefix = ["🌱", "編集", "Alpha"][choose(3)] + " " + i + "\n";
            const suffix = "\n" + i + " " + ["End", "終", "🧭"][choose(3)];
            const left = choose(2) === 0;
            const mine = left ? prefix + base : base + suffix;
            const theirs = left ? base + suffix : prefix + base;
            const expected = prefix + base + suffix;

            if (adapter.edit) {
                await adapter.edit(path, mine);
            } else {
                await adapter.fs.writeIfUnchanged(path, bytes(base), {
                    content: bytes(mine)
                });
            }

            const version = snapshot.headEventId + 1;
            contents[version] = theirs;
            snapshot = {
                headEventId: version,
                stateTag: version + ":peer",
                documents: [vaultDoc(id, path, version, theirs)]
            };

            loseReply = i === 0 || choose(3) === 0;
            client.syncLocallyUpdatedFiles([path]);

            if (loseReply) {
                await assert.rejects(client.waitUntilFinished());
                assert(!loseReply, "did not reach commit");
                await client.destroy();

                if (adapter.reopen) {
                    adapter = await adapter.reopen();
                }

                client = await start();
            } else {
                await client.waitUntilFinished();
            }

            const disk = await adapter.fs.read(path);
            const checkpoint = await adapter.persistence.load();

            assert.equal(new TextDecoder().decode(disk?.content), expected);
            assert.equal(published.length, i + 1);
            assert.equal(published[i], expected);
            assert.equal(checkpoint?.sync?.docs[id]?.path, path);
            assert.equal(checkpoint.sync.headEventId, version + 1);
            assert.deepEqual(Object.keys(checkpoint.sync.inFlight ?? {}), []);
        }
    } finally {
        await client.destroy();
    }

    return published;
}
