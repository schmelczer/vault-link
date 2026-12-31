import assert from "node:assert/strict";
import { it } from "node:test";
import { Logger, LogLevel } from "../../src/tracing/logger";
import { ClientStore } from "../../src/persistence/store";
import {
    DEFAULT_SETTINGS,
    settingsEffects
} from "../../src/persistence/settings";
import { SyncClient } from "../../src/sync-client";
import { MemoryDisk, MemoryPersistence } from "../test-helpers";

it("rejects invalid server settings before writing metadata", async (context) => {
    const persistence = new MemoryPersistence({
        settings: { remoteUri: "https://example.com" }
    });
    const store = await ClientStore.load(persistence);
    const save = context.mock.method(persistence, "save");

    for (const remoteUri of ["", "https://user:password@example.com"]) {
        await assert.rejects(
            store.saveSettings({ ...store.settings, remoteUri }),
            /server URL/u
        );
    }

    assert.equal(save.mock.callCount(), 0);
    assert.equal(store.settings.remoteUri, "https://example.com");
});

it("redacts tokens while loading and updating settings", async () => {
    const logger = new Logger();

    const store = await ClientStore.load(
        new MemoryPersistence({ settings: { token: "loaded-secret" } }),
        logger
    );

    await store.saveSettings({ ...store.settings, token: "updated-secret" });

    const messages = logger
        .getMessages(LogLevel.DEBUG)
        .map((entry) => entry.message)
        .join("\n");

    assert.doesNotMatch(messages, /loaded-secret|updated-secret/u);
    assert.match(messages, /\[REDACTED\]/u);
});

it("publishes saved settings and allows listeners to update them again", async () => {
    const persistence = new MemoryPersistence({
        settings: { remoteUri: "https://example.com", requestTimeoutMs: 7 }
    });

    const client = await SyncClient.create({
        fs: new MemoryDisk(),
        persistence
    });
    const notifications: number[] = [];

    client.onSettingsChanged.add(async (next, old) => {
        notifications.push(next.requestTimeoutMs);
        next.requestTimeoutMs = 20;

        if (old.requestTimeoutMs === 7) {
            await client.setSettings({ requestTimeoutMs: 10 });
        }
    });

    persistence.boundary = (label): void => {
        if (label === "before:save") {
            throw new Error("save failed");
        }
    };

    await assert.rejects(
        client.setSettings({ requestTimeoutMs: 8 }),
        /save failed/u
    );
    assert.equal(client.settings.requestTimeoutMs, 7);
    assert.deepEqual(notifications, []);

    persistence.boundary = (): void => undefined;

    const update = { requestTimeoutMs: 9 };
    const saved = client.setSettings(update);
    update.requestTimeoutMs = 20;

    await saved;

    const snapshot = client.settings;
    snapshot.requestTimeoutMs = 20;

    assert.deepEqual(notifications, [9, 10]);
    assert.equal(client.settings.requestTimeoutMs, 10);
    assert.deepEqual(persistence.snapshot().settings, client.settings);

    await client.destroy();
});

it("drops obsolete settings when loading and saving a checkpoint", async () => {
    const settings = { token: "test", obsolete: ["private/**"] };
    const persistence = new MemoryPersistence({ settings });

    const store = await ClientStore.load(persistence);
    await store.saveSettings({ ...store.settings, requestTimeoutMs: 1 });

    assert.equal(store.settings.token, "test");
    assert.equal(Object.hasOwn(store.settings, "obsolete"), false);
    assert.equal(
        Object.hasOwn(persistence.snapshot().settings ?? {}, "obsolete"),
        false
    );
});

it("protects local state and the active config across settings updates and reloads", async () => {
    const persistence = Object.assign(new MemoryPersistence(), {
        vaultRelativePath: ".config/client.yaml"
    });
    const store = await ClientStore.load(persistence);

    await store.saveSettings({ ...store.settings, requestTimeoutMs: 1 });

    for (const current of [store, await ClientStore.load(persistence)]) {
        for (const path of [
            ".vaultlink",
            ".vault-link-sync/state.json",
            "project/.GiT/config",
            "nested/.vaultlink/state.sqlite",
            ".VAULTLINK/state.sqlite",
            ".config/client.yaml",
            ".config/CLIENT.yaml.backup",
            ".config/client.yaml.123.tmp"
        ]) {
            assert.equal(current.isMetadata(path), true, path);
        }

        for (const path of [
            "notes/.hidden.md",
            "notes/client.yaml",
            ".config/other.yaml",
            ".config/client.yaml-old"
        ]) {
            assert.equal(current.isMetadata(path), false, path);
        }
    }
});

it("separates reconnects and timer changes", () => {
    const settings = DEFAULT_SETTINGS;
    const effects = (
        change: Partial<typeof settings>
    ): ReturnType<typeof settingsEffects> =>
        settingsEffects(settings, { ...settings, ...change });

    assert.deepEqual(effects({ requestTimeoutMs: 5 }), {
        reconnect: false,
        rescheduleSync: false,
        rescheduleSocket: false
    });
    assert.deepEqual(
        effects({
            networkRetryIntervalMs: 10,
            webSocketRetryIntervalMs: 20
        }),
        {
            reconnect: false,
            rescheduleSync: true,
            rescheduleSocket: true
        }
    );
    assert.deepEqual(effects({ token: "new token" }), {
        reconnect: true,
        rescheduleSync: false,
        rescheduleSocket: false
    });
});
