import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    incrementalPersistence,
    type CheckpointFiles,
    type MetadataPersistenceProvider,
    type StoredClient
} from "sync-client";
import { JsonSnapshot, nodeCheckpointFiles } from "sync-client/node";
import { mobileCheckpointFiles } from "./checkpoint";

type State = NonNullable<StoredClient["sync"]>;

const initial: State = {
    vaultKey: "notes",
    docs: { a: { path: "a.md" }, b: { path: "b.md" } },
    remoteDocs: {}
};

const edited: State = {
    ...initial,
    docs: { a: { path: "flügel.md" }, b: { path: "b.md" } },
    pendingStateTag: "1:pending",
    inFlight: { a: { kind: "delete" } }
};

const removed: State = {
    ...initial,
    docs: { b: { path: "b.md" } },
    stateTag: "1:ready",
    headEventId: 1
};

const changed = new Set(["a"]);

test("desktop migrates a legacy snapshot and replays receipts, removals and replacements", async (t) => {
    const dir = await fs.mkdtemp(join(tmpdir(), "checkpoint-"));
    t.after(async () => fs.rm(dir, { recursive: true, force: true }));
    const file = join(dir, "data.json");
    const json = new JsonSnapshot(file);
    const open = (): MetadataPersistenceProvider =>
        incrementalPersistence(json, nodeCheckpointFiles(file));

    await json.save({ sync: initial });

    const writer = open();
    assert.deepEqual(await writer.load(), { sync: initial });

    await writer.save({ sync: initial }, changed);
    const baseline = await fs.readFile(file, "utf8");
    const backup = (await fs.readdir(dir)).find((name) =>
        name.includes(".before-v2-")
    );

    assert.ok(backup !== undefined);
    assert.equal(
        await fs.readFile(join(dir, backup), "utf8"),
        JSON.stringify({ sync: initial })
    );
    assert.notEqual((await json.load())?.sync?.vaultKey, initial.vaultKey);

    await writer.save({ sync: edited }, changed);

    assert.deepEqual(await open().load(), { sync: edited });
    assert.equal(await fs.readFile(file, "utf8"), baseline);

    const log = file + ".log.0";
    const saved = await fs.readFile(log, "utf8");
    await fs.writeFile(log, saved.replaceAll("flügel.md", "flüger.md"));

    await assert.rejects(open().load(), /Damaged checkpoint/u);

    await fs.writeFile(log, saved);
    await writer.save({ sync: removed }, changed);

    assert.deepEqual(await open().load(), { sync: removed });

    await writer.save({ sync: initial });

    assert.deepEqual(await open().load(), { sync: initial });

    const active = file + ".log.1";
    await fs.unlink(active);
    await fs.symlink(file, active);

    await assert.rejects(open().load(), /Unsupported metadata file/u);
    await assert.rejects(
        writer.save({ sync: edited }, changed),
        /Unsupported metadata file/u
    );
});

test("migration backs up a replayed legacy log before rotating and rejects future formats", async () => {
    const memory = memorySnapshot();
    const logs = new Map<number, string>();
    const backups: string[] = [];
    const files: CheckpointFiles = {
        read: async (slot) => logs.get(slot) ?? "",
        start: async (slot, line) => {
            logs.set(slot, line);
        },
        append: async (slot, _size, line) => {
            logs.set(slot, logs.get(slot) + line);
        },
        backup: async (snapshot) => {
            backups.push(snapshot);
        }
    };
    const writer = incrementalPersistence(memory, files);
    await writer.save({ sync: initial });
    await writer.save({ sync: edited }, changed);

    const stored = await memory.load();
    assert.ok(stored && "checkpointLog" in stored);
    const reference: unknown = stored.checkpointLog;
    assert.ok(
        reference !== null && typeof reference === "object" && "id" in reference
    );
    const legacy = {
        sync: initial,
        checkpointLog: { slot: 0, id: reference.id }
    };
    await memory.save(legacy);

    const reader = incrementalPersistence(memory, files);
    assert.deepEqual(await reader.load(), { sync: edited });
    await reader.save({ sync: removed }, changed);

    assert.deepEqual(
        backups.map((text): unknown => JSON.parse(text)),
        [{ sync: edited }]
    );
    assert.deepEqual(await reader.load(), { sync: removed });

    const future = { ...stored, checkpointLog: { ...reference, format: 99 } };
    await memory.save(future);

    await assert.rejects(reader.load(), /Unsupported sync checkpoint format/u);
    await assert.rejects(
        reader.save({ sync: initial }),
        /Unsupported sync checkpoint format/u
    );
});

test("deferred migration backs up the last durable snapshot even if the caller reuses its tables", async () => {
    const memory = memorySnapshot();
    const files = memoryLog();
    const writer = incrementalPersistence(memory, files, true);
    const sync = structuredClone(edited);

    await writer.save({ sync: initial });
    await writer.save({ sync });
    delete sync.docs.a;

    await assert.rejects(writer.save({ sync }, changed), /back up/u);
    assert.deepEqual(await memory.load(), { sync: edited });

    const backups: string[] = [];
    files.backup = async (snapshot): Promise<void> => {
        backups.push(snapshot);
    };

    await writer.save({ sync }, changed);

    assert.deepEqual(backups, [JSON.stringify({ sync: edited })]);
    assert.deepEqual(await writer.load(), { sync });
});

test("an interrupted mobile append preserves completed records and rotates at the next save", async () => {
    const memory = memorySnapshot();
    const contents = new Map<string, string>();
    let fail = false;
    const files = mobileCheckpointFiles(
        {
            read: async (path) => contents.get(path) ?? "",
            write: async (path, text) => {
                contents.set(path, text);
            },
            append: async (path, text) => {
                const previous = contents.get(path) ?? "";
                if (fail) {
                    contents.set(path, previous + text.slice(0, -5));
                    throw new Error("Interrupted");
                }

                contents.set(path, previous + text);
            },
            stat: async (path) => ({
                type: "file",
                ctime: 0,
                mtime: 0,
                size: Buffer.byteLength(contents.get(path) ?? "")
            })
        },
        "plugin/data.json"
    );
    const open = (): MetadataPersistenceProvider =>
        incrementalPersistence(memory, files);

    const writer = open();
    await writer.save({ sync: initial });
    await writer.save({ sync: edited }, changed);
    fail = true;

    await assert.rejects(
        writer.save({ sync: removed }, changed),
        /Interrupted/u
    );

    const reopened = open();

    assert.deepEqual(await reopened.load(), { sync: edited });

    await reopened.save({ sync: removed }, changed);

    assert.deepEqual(await open().load(), { sync: removed });

    contents.set("plugin/data.json.log.1", "stale\n");

    await assert.rejects(open().load(), /do not match/u);
});

test("a failed snapshot rotation cannot overwrite the active log on retry", async () => {
    const memory = memorySnapshot();
    const files = memoryLog();
    const open = (): MetadataPersistenceProvider =>
        incrementalPersistence(memory, files);
    const writer = open();
    await writer.save({ sync: initial });
    await writer.save({ sync: edited }, changed);

    const { save } = memory;
    memory.save = async (data): Promise<void> => {
        await save(data);
        throw Error("Lost acknowledgement");
    };

    await assert.rejects(
        writer.save({ sync: removed }),
        /Lost acknowledgement/u
    );

    assert.deepEqual(await open().load(), { sync: removed });

    memory.save = async (): Promise<void> => {
        throw Error("Failed before publish");
    };

    await assert.rejects(
        writer.save({ sync: initial }),
        /Failed before publish/u
    );

    assert.deepEqual(await open().load(), { sync: removed });

    memory.save = save;
    await writer.save({ sync: initial });

    assert.deepEqual(await open().load(), { sync: initial });
});

test("10,000 small notes use bounded, incremental saves across compactions", async () => {
    let written = 0;
    let snapshots = 0;
    const count = (line: string): void => {
        written += Buffer.byteLength(line);
    };
    const snapshot = memorySnapshot((text) => {
        snapshots++;
        count(text);
    });
    const files = memoryLog(count);
    const writer = incrementalPersistence(snapshot, files);
    const sync: State = { vaultKey: "vault", docs: {}, remoteDocs: {} };
    const notes = 10_000;

    for (let i = 0; i < notes; i++) {
        sync.docs[String(i)] = {
            path: i + ".md",
            observedHash: "1".repeat(64)
        };
    }

    await writer.save({ sync });

    for (let i = 0; i < notes; i++) {
        const path = i + ".md";
        sync.headEventId = i + 1;
        sync.stateTag = sync.headEventId + ":tag";
        sync.remoteDocs[String(i)] = {
            path,
            contentVersion: i + 1,
            version: i + 1,
            contentSize: 8,
            userId: "me"
        };

        await writer.save({ sync }, new Set([String(i)]));
    }

    const reopened = incrementalPersistence(snapshot, files);

    assert.ok(snapshots >= 2 && snapshots < 5);
    assert.ok(written < 10_000_000, "metadata write volume: " + written);
    assert.deepEqual((await reopened.load())?.sync, sync);
});

function memorySnapshot(
    onWrite?: (text: string) => void
): MetadataPersistenceProvider {
    let stored: StoredClient | undefined = undefined;

    return {
        load: async () => structuredClone(stored),
        save: async (data): Promise<void> => {
            onWrite?.(JSON.stringify(data));
            stored = structuredClone(data);
        }
    };
}

function memoryLog(onWrite?: (text: string) => void): CheckpointFiles {
    const lines = ["", ""];

    return {
        read: async (slot) => lines[slot] ?? "",
        start: async (slot, line): Promise<void> => {
            onWrite?.(line);
            lines[slot] = line;
        },
        append: async (slot, _size, line): Promise<void> => {
            onWrite?.(line);
            lines[slot] += line;
        }
    };
}
