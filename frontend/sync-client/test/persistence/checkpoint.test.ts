import { testId } from "../values";
import {
    parseStateTag,
    parseVaultUpdateId,
    parseRelativePath,
    parseContentHash
} from "../../src/domain";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    incrementalPersistence,
    type CheckpointFiles,
    type CheckpointSnapshot,
    type SnapshotStore,
    type MetadataPersistenceProvider,
    type StoredClient
} from "sync-client";
import { JsonSnapshot, nodeCheckpointFiles } from "sync-client/node";

type State = NonNullable<StoredClient["sync"]>;

const initial: State = {
    vaultKey: "notes",
    docs: {
        [testId("a")]: { path: parseRelativePath("a.md") },
        [testId("b")]: { path: parseRelativePath("b.md") }
    },
    remoteDocs: {}
};

const edited: State = {
    ...initial,
    docs: {
        [testId("a")]: { path: parseRelativePath("flügel.md") },
        [testId("b")]: { path: parseRelativePath("b.md") }
    },
    pendingStateTag: parseStateTag("1:pending"),
    inFlight: { [testId("a")]: { kind: "delete" } }
};

const removed: State = {
    ...initial,
    docs: { [testId("b")]: { path: parseRelativePath("b.md") } },
    stateTag: parseStateTag("1:ready"),
    headEventId: parseVaultUpdateId(1)
};

const changed = new Set([testId("a")]);

test("the Node store replays receipts, removals and replacements", async (t) => {
    const dir = await fs.mkdtemp(join(tmpdir(), "checkpoint-"));
    t.after(async () => fs.rm(dir, { recursive: true, force: true }));

    const file = join(dir, "client.json");
    const json = new JsonSnapshot(file);
    const open = (): MetadataPersistenceProvider =>
        incrementalPersistence(json, nodeCheckpointFiles(file));

    const writer = open();

    await writer.save({ sync: initial });

    assert.deepEqual(await open().load(), { sync: initial });
    const baseline = await fs.readFile(file, "utf8");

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

    if (process.platform === "win32") {
        await fs.symlink(join(dir, "missing"), active, "junction");
    } else {
        await fs.symlink(file, active);
    }

    await assert.rejects(open().load(), /Unsupported metadata file/u);
    await assert.rejects(
        writer.save({ sync: edited }, changed),
        /Unsupported metadata file/u
    );
});

test("unsupported formats stop both incremental and full saves", async () => {
    const memory = memorySnapshot();
    const files = memoryLog();
    const writer = incrementalPersistence(memory, files);
    await writer.save({ sync: initial });

    const saved = await memory.load();
    assert.ok(saved?.checkpointLog);
    saved.checkpointLog.format = 999;
    await memory.save(saved);

    const reader = incrementalPersistence(memory, files);

    await assert.rejects(reader.load(), /Unsupported sync checkpoint format/u);
    await assert.rejects(
        reader.save({ sync: edited }, changed),
        /Unsupported sync checkpoint format/u
    );
    await assert.rejects(
        reader.save({ sync: initial }),
        /Unsupported sync checkpoint format/u
    );
});

test("unversioned checkpoints cannot replace an active log", async () => {
    const memory = memorySnapshot();
    const files = memoryLog();
    const writer = incrementalPersistence(memory, files);
    await writer.save({ sync: initial });

    const saved = await memory.load();
    assert.ok(saved?.checkpointLog);
    Reflect.deleteProperty(saved.checkpointLog, "format");
    await memory.save(saved);

    const reader = incrementalPersistence(memory, files);

    await assert.rejects(reader.load(), /Unsupported sync checkpoint format/u);
    await assert.rejects(
        reader.save({ sync: edited }),
        /Unsupported sync checkpoint format/u
    );
    assert.deepEqual(await memory.load(), saved);
});

test("an incomplete checkpoint cannot be replayed or overwritten", async (t) => {
    const dir = await fs.mkdtemp(join(tmpdir(), "checkpoint-"));
    t.after(async () => fs.rm(dir, { recursive: true, force: true }));

    const file = join(dir, "client.json");
    const snapshot = new JsonSnapshot(file);
    const reader = incrementalPersistence(snapshot, memoryLog());

    await fs.writeFile(
        file,
        JSON.stringify({ checkpointLog: { slot: 0, id: "missing" } })
    );

    await assert.rejects(reader.load(), /Invalid sync checkpoint/u);
    await assert.rejects(
        reader.save({ sync: initial }),
        /Invalid sync checkpoint/u
    );
});

test("a torn append preserves completed records and rotates at the next save", async () => {
    const memory = memorySnapshot();
    const files = memoryLog();
    const { append } = files;
    let fail = false;

    files.append = async (slot, size, line): Promise<void> => {
        assert.equal(Buffer.byteLength(await files.read(slot)), size);

        if (fail) {
            await append(slot, size, line.slice(0, -5));
            throw new Error("Interrupted");
        }

        await append(slot, size, line);
    };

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

    await files.start(1, "stale\n");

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
        sync.docs[testId(String(i))] = {
            path: parseRelativePath(i + ".md"),
            observedHash: parseContentHash("1".repeat(64))
        };
    }

    await writer.save({ sync });

    for (let i = 0; i < notes; i++) {
        const path = parseRelativePath(i + ".md");
        sync.headEventId = parseVaultUpdateId(i + 1);
        sync.stateTag = parseStateTag(sync.headEventId + ":tag");
        sync.remoteDocs[testId(String(i))] = {
            path,
            contentVersion: sync.headEventId,
            version: sync.headEventId,
            contentSize: 8,
            contentHash: parseContentHash("a".repeat(64)),
            userId: "me"
        };

        await writer.save({ sync }, new Set([testId(String(i))]));
    }

    const reopened = incrementalPersistence(snapshot, files);

    assert.ok(snapshots >= 2 && snapshots < 5);
    assert.ok(written < 10_000_000, "metadata write volume: " + written);
    assert.deepEqual((await reopened.load())?.sync, sync);
});

function memorySnapshot(onWrite?: (text: string) => void): SnapshotStore {
    let stored: CheckpointSnapshot | undefined = undefined;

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
