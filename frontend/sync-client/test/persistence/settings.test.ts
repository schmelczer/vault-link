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

it("keeps the unlimited default across JSON saves and reloads", async () => {
    const persistence = new MemoryPersistence();
    const store = await ClientStore.load(persistence);

    assert(!store.files.isOversized(Number.MAX_SAFE_INTEGER));

    await store.saveSettings({ ...store.settings, maxFileSizeMB: 0 });

    assert(!store.files.isOversized(0));
    assert(store.files.isOversized(1));

    await store.saveSettings({
        ...store.settings,
        maxFileSizeMB: DEFAULT_SETTINGS.maxFileSizeMB
    });
    const saved = JSON.stringify(persistence.snapshot());
    const reloaded = await ClientStore.load(
        new MemoryPersistence(JSON.parse(saved))
    );

    assert(!reloaded.files.isOversized(Number.MAX_SAFE_INTEGER));
});

it("applies saved file eligibility rules, including hidden files", async () => {
    const store = await ClientStore.load(
        new MemoryPersistence({
            settings: {
                ignorePatterns: [".git/**"],
                maxFileSizeMB: 1
            }
        }),
        new Logger()
    );

    assert(store.files.isIgnored(".git/objects/.object"));
    assert(store.files.isIgnored(".vault-link-sync/state.json"));
    assert(!store.files.isIgnored("notes/object.md"));
    assert(!store.files.isOversized(1024 * 1024));
    assert(store.files.isOversized(1024 * 1024 + 1));

    await store.saveSettings({
        ...store.settings,
        ignorePatterns: ["notes/**"],
        maxFileSizeMB: 2
    });

    assert(!store.files.isIgnored(".git/objects/.object"));
    assert(store.files.isIgnored("notes/.hidden.md"));
    assert(!store.files.isOversized(1024 * 1024 + 1));
});

it("publishes saved settings and allows listeners to update them again", async () => {
    const persistence = new MemoryPersistence({
        settings: { remoteUri: "https://example.com", maxFileSizeMB: 7 }
    });

    const client = await SyncClient.create({
        fs: new MemoryDisk(),
        persistence
    });
    const original = ["private/**"];
    const notifications: number[] = [];

    client.onSettingsChanged.add(async (next, old) => {
        notifications.push(next.maxFileSizeMB);
        old.ignorePatterns.push("listener mutation");
        next.ignorePatterns.push("listener mutation");

        if (old.maxFileSizeMB === 7) {
            await client.setSettings({ maxFileSizeMB: 10 });
        }
    });

    persistence.boundary = (label): void => {
        if (label === "before:save") {
            throw new Error("save failed");
        }
    };

    await assert.rejects(
        client.setSettings({ maxFileSizeMB: 8 }),
        /save failed/u
    );
    assert.equal(client.settings.maxFileSizeMB, 7);
    assert.deepEqual(notifications, []);

    persistence.boundary = (): void => undefined;

    const saved = client.setSettings({
        maxFileSizeMB: 9,
        ignorePatterns: original
    });
    original.push("caller mutation");

    await saved;

    const snapshot = client.settings;
    snapshot.maxFileSizeMB = 20;
    snapshot.ignorePatterns.push("reader mutation");

    assert.deepEqual(notifications, [9, 10]);
    assert.equal(client.settings.maxFileSizeMB, 10);
    assert.deepEqual(client.settings.ignorePatterns, ["private/**"]);
    assert.deepEqual(persistence.snapshot().settings, client.settings);

    await client.destroy();
});

it("protects local state and the active config across ignore edits and reloads", async () => {
    const persistence = Object.assign(new MemoryPersistence(), {
        vaultRelativePath: ".config/client.yaml"
    });
    const store = await ClientStore.load(persistence);

    await store.saveSettings({ ...store.settings, ignorePatterns: [] });

    for (const current of [store, await ClientStore.load(persistence)]) {
        for (const path of [
            ".vaultlink",
            ".VAULTLINK/state.sqlite",
            ".config/client.yaml",
            ".config/CLIENT.yaml.backup",
            ".config/client.yaml.123.tmp"
        ]) {
            assert.equal(current.files.isIgnored(path), true, path);
        }

        for (const path of [
            "notes/client.yaml",
            ".config/other.yaml",
            ".config/client.yaml-old"
        ]) {
            assert.equal(current.files.isIgnored(path), false, path);
        }
    }
});

it("separates reconnects, file rules and timer changes", () => {
    const settings = { ...DEFAULT_SETTINGS, ignorePatterns: ["a", "b"] };
    const effects = (
        change: Partial<typeof settings>
    ): ReturnType<typeof settingsEffects> =>
        settingsEffects(settings, { ...settings, ...change });

    assert.deepEqual(
        effects({ ignorePatterns: ["a", "b"], requestTimeoutMs: 5 }),
        {
            reconnect: false,
            rescan: false,
            rescheduleSync: false,
            rescheduleSocket: false
        }
    );
    assert.deepEqual(
        effects({
            ignorePatterns: ["b", "a"],
            networkRetryIntervalMs: 10,
            webSocketRetryIntervalMs: 20
        }),
        {
            reconnect: false,
            rescan: true,
            rescheduleSync: true,
            rescheduleSocket: true
        }
    );
    assert.deepEqual(effects({ token: "new token" }), {
        reconnect: true,
        rescan: true,
        rescheduleSync: false,
        rescheduleSocket: false
    });
});
