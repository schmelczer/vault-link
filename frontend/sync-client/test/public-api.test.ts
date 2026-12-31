import assert from "node:assert/strict";
import { test } from "node:test";
import { SyncClient, type SyncClientOptions } from "sync-client";
import { MemoryDisk, MemoryPersistence } from "./test-helpers";

test("a client exposes subscriptions without handing over its publishers", async (t) => {
    const options: SyncClientOptions = {
        fs: new MemoryDisk(),
        persistence: new MemoryPersistence()
    };
    const client = await SyncClient.create(options);
    t.after(async () => client.destroy());

    const timeouts: number[] = [];
    const unsubscribe = client.onSettingsChanged.add((settings) => {
        timeouts.push(settings.requestTimeoutMs);
    });

    await client.setSettings({ requestTimeoutMs: 10 });
    unsubscribe();
    await client.setSettings({ requestTimeoutMs: 20 });

    assert.deepEqual(timeouts, [10]);
    assert.equal("store" in client, false);
    assert.equal("session" in client, false);
    assert.equal("addHistoryEntry" in client.history, false);

    for (const source of [
        client.onSettingsChanged,
        client.onSyncStateChanged,
        client.onSyncAttemptStatusChanged,
        client.onWebSocketStatusChanged,
        client.onRemoteCursorsUpdated,
        client.onTransferProgress,
        client.history.onHistoryUpdated,
        client.logger.onLogEmitted
    ]) {
        assert.deepEqual(Object.keys(source).sort(), ["add", "remove"]);
        assert(Object.isFrozen(source));
    }
});
