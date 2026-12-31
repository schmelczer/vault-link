import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    DEFAULT_SETTINGS,
    parseContentHash,
    parseDocumentId,
    parseVaultUpdateId,
    parseRelativePath,
    parseRequestId,
    parseStateTag,
    type SyncSettings,
    type StoredClient
} from "sync-client";
import {
    CHECKPOINT_FILENAME,
    CHECKPOINT_SCHEMA_VERSION,
    METADATA_DIRECTORY
} from "../src/consts";
import { VaultState } from "../src/vault-state";
import { createTestMount } from "./test-mount";
import { NodeFileSystemOperations, ClientPersistence } from "sync-client/node";

const noteId = parseDocumentId("12345678-0000-0000-0000-000000000001");

interface StateFixture {
    root: string;
    replace: () => Promise<void>;
    dir: string;
    checkpoint: string;
    disk: NodeFileSystemOperations;
    settings: SyncSettings;
    open: () => VaultState;
}

async function fixture(t: TestContext): Promise<StateFixture> {
    const base = await fs.mkdtemp(join(tmpdir(), "vaultlink-state-"));
    t.after(async () => fs.rm(base, { recursive: true, force: true }));

    const { root, replace } = await createTestMount(base);
    const dir = join(root, METADATA_DIRECTORY);
    const checkpoint = join(dir, CHECKPOINT_FILENAME);

    await fs.mkdir(dir);

    const disk = new NodeFileSystemOperations(root);
    const settings = { ...DEFAULT_SETTINGS, token: "private-test-credential" };

    const open = (): VaultState =>
        VaultState.open(dir, settings, disk.verifyRoot);

    return { root, replace, dir, checkpoint, disk, settings, open };
}

test("one writer owns durable receipts and releases its lock on close", async (t) => {
    const { checkpoint, open, settings } = await fixture(t);
    const state = open();
    const sync: NonNullable<StoredClient["sync"]> = {
        vaultKey: "v",
        docs: { [noteId]: { path: parseRelativePath("x") } },
        remoteDocs: {},
        inFlight: {
            [noteId]: {
                kind: "upload",
                baseStateTag: parseStateTag("0:empty"),
                requestId: parseRequestId(crypto.randomUUID()),
                path: parseRelativePath("x"),
                parentVersion: null
            }
        }
    };

    try {
        assert.throws(open, /Another client owns/);
        assert.deepEqual(await state.load(), { settings });

        await state.save({ sync, settings });
    } finally {
        state.close();
    }

    const next = open();

    try {
        assert.deepEqual(
            JSON.parse(JSON.stringify((await next.load()).sync)),
            sync
        );

        await next.save({ sync: { vaultKey: "v", docs: {}, remoteDocs: {} } });
    } finally {
        next.close();
    }

    assert.equal(
        (await fs.readFile(checkpoint)).includes(settings.token),
        false
    );

    const last = open();

    try {
        assert.deepEqual(JSON.parse(JSON.stringify((await last.load()).sync)), {
            vaultKey: "v",
            docs: {},
            remoteDocs: {}
        });
    } finally {
        last.close();
    }
});

test("a newer checkpoint schema prevents startup", async (t) => {
    const { checkpoint, open } = await fixture(t);
    open().close();

    const db = new DatabaseSync(checkpoint);
    db.exec(`PRAGMA user_version=${CHECKPOINT_SCHEMA_VERSION + 1}`);
    db.close();

    assert.throws(open, /Unsupported SQLite checkpoint format/u);
});

test("checkpoint loading rejects orphaned rows and malformed regions", async (t) => {
    const { checkpoint, open } = await fixture(t);
    open().close();

    const db = new DatabaseSync(checkpoint);
    db.exec("INSERT INTO state VALUES ('docs', 'id', '{}')");
    db.close();

    const orphan = open();

    try {
        await assert.rejects(orphan.load(), /Missing vault checkpoint header/u);
    } finally {
        orphan.close();
    }

    const corrupt = new DatabaseSync(checkpoint);
    corrupt.exec(`INSERT INTO state VALUES ('checkpoint', '', '{"vaultKey":"v"}'),
        ('checkpoint', 'unexpected', '{}')`);
    corrupt.close();

    const invalid = open();

    try {
        await assert.rejects(invalid.load(), /Invalid vault checkpoint row/u);
    } finally {
        invalid.close();
    }
});

test("a replaced vault cannot be scanned or receive a checkpoint", async (t) => {
    const { root, disk, open, replace } = await fixture(t);
    const state = open();

    try {
        await replace();

        await assert.rejects(disk.listFilesRecursively(), /replaced/);
        await assert.rejects(
            state.save({ sync: { vaultKey: "v", docs: {}, remoteDocs: {} } }),
            /replaced/
        );
        assert.deepEqual(await fs.readdir(root), []);
    } finally {
        state.close();
    }
});

test("linked SQLite checkpoints stop startup", async (t) => {
    const { dir, checkpoint, open } = await fixture(t);

    await fs.symlink(join(dir, "missing"), checkpoint, "junction");

    assert.throws(open, /Unsupported metadata/);
});

test("JSON host persistence validates the file and preserves the last complete save", async (t) => {
    const { dir } = await fixture(t);
    const file = join(dir, "client.json");
    const store = new ClientPersistence(file);

    assert.equal(await store.load(), undefined);

    const data: StoredClient = {
        settings: { token: "host-managed" },
        sync: { vaultKey: "v", docs: {}, remoteDocs: {} }
    };

    await store.save(data);
    const savedFiles = await fs.readdir(dir);

    const invalid = {
        ...data,

        toJSON(): never {
            throw Error("failed to serialize");
        }
    };

    await assert.rejects(store.save(invalid), /failed to serialize/);

    assert.deepEqual(await fs.readdir(dir), savedFiles);
    assert.deepEqual(await store.load(), data);

    await fs.writeFile(file, "{");
    await assert.rejects(store.load(), /client\.json/);

    await fs.unlink(file);
    await fs.symlink(join(dir, "missing"), file, "junction");

    await assert.rejects(store.load(), /metadata file/);
    await assert.rejects(store.save(data), /metadata file/);
});

test("a failed receipt transaction rolls back its document and can be retried", async (t) => {
    const { checkpoint, open } = await fixture(t);
    open().close();

    const db = new DatabaseSync(checkpoint);
    db.exec(
        "CREATE TRIGGER reject_receipt BEFORE INSERT ON state WHEN NEW.region='inFlight' BEGIN SELECT RAISE(ABORT, 'fault'); END"
    );
    db.close();

    const requestId = parseRequestId(crypto.randomUUID());
    const sync: NonNullable<StoredClient["sync"]> = {
        vaultKey: "v",
        docs: { [noteId]: { path: parseRelativePath("note") } },
        remoteDocs: {},
        inFlight: {
            [noteId]: {
                kind: "upload",
                baseStateTag: parseStateTag("0:empty"),
                requestId,
                parentVersion: null,
                path: parseRelativePath("note")
            }
        }
    };
    const first = open();

    try {
        await assert.rejects(first.save({ sync }), /fault/);
    } finally {
        first.close();
    }

    const repair = new DatabaseSync(checkpoint);
    assert.equal(repair.prepare("SELECT count(*) AS n FROM state").get()?.n, 0);

    repair.exec("DROP TRIGGER reject_receipt");
    repair.close();

    const retry = open();

    try {
        await retry.save({ sync });
    } finally {
        retry.close();
    }

    const final = open();

    try {
        const receipt = (await final.load()).sync?.inFlight?.[noteId];

        assert.equal(receipt?.kind, "upload");
        assert.equal(receipt.requestId, requestId);
    } finally {
        final.close();
    }
});

test("a lost SQLite commit result cannot leave an abandoned row after retry", async (t) => {
    const { dir, settings, disk, open } = await fixture(t);
    let interrupt: string | undefined = undefined;
    const state = VaultState.open(
        dir,
        settings,
        disk.verifyRoot,
        undefined,
        (point) => {
            if (point === interrupt) {
                throw Error(point);
            }
        }
    );
    const empty = { vaultKey: "v", docs: {}, remoteDocs: {} };
    const draft = {
        ...empty,
        docs: { [noteId]: { path: parseRelativePath("x") } }
    };

    try {
        await state.save({ sync: empty });

        interrupt = "native:sqlite-after-commit";
        await assert.rejects(state.save({ sync: draft }), /after-commit/);

        // The first rebuild also fails, so the next save must still rebuild
        // the document table even though the caller has no changed IDs.
        interrupt = "native:sqlite-before-commit";
        await assert.rejects(
            state.save({ sync: empty }, new Set()),
            /before-commit/
        );

        interrupt = undefined;
        await state.save({ sync: empty }, new Set());
    } finally {
        state.close();
    }

    const restarted = open();

    try {
        const { sync } = await restarted.load();

        assert.ok(sync);
        assert.deepEqual(Object.keys(sync.docs), []);
    } finally {
        restarted.close();
    }
});

test("preview only accepts an idle, initialized, empty database", async (t) => {
    const { checkpoint, open } = await fixture(t);
    const writer = open();

    try {
        assert.equal(VaultState.isEmpty(checkpoint), false);
    } finally {
        writer.close();
    }

    const before = await fs.readFile(checkpoint);

    assert.equal(VaultState.isEmpty(checkpoint), true);
    assert.deepEqual(await fs.readFile(checkpoint), before);

    const bound = open();
    try {
        await bound.save({ sync: { vaultKey: "v", docs: {}, remoteDocs: {} } });
    } finally {
        bound.close();
    }

    assert.equal(VaultState.isEmpty(checkpoint), false);

    const db = new DatabaseSync(checkpoint);
    db.exec("DELETE FROM state; PRAGMA application_id=0");
    db.close();

    assert.equal(VaultState.isEmpty(checkpoint), false);
});

for (const damage of [
    "missing remote",
    "legacy",
    "missing local",
    "missing counts"
]) {
    test("checkpoint recovery with " + damage, async (t) => {
        const { checkpoint, open } = await fixture(t);
        const version = parseVaultUpdateId(1);
        const stateTag = parseStateTag("1:h");
        const path = parseRelativePath("note.md");
        const contentHash = parseContentHash("a".repeat(64));
        const sync = {
            vaultKey: "v",
            stateTag,
            headEventId: version,
            docs: {
                [noteId]: {
                    path,
                    basePath: path,
                    baseVersion: version,
                    baseContent: { version, hash: contentHash },
                    observedHash: contentHash
                }
            },
            remoteDocs: {
                [noteId]: {
                    path,
                    version,
                    contentVersion: version,
                    contentHash,
                    contentSize: 5,
                    userId: "peer"
                }
            }
        };
        const writer = open();
        try {
            await writer.save({ sync });
        } finally {
            writer.close();
        }

        const db = new DatabaseSync(checkpoint);

        if (damage === "legacy") {
            db.exec(
                "UPDATE state SET value=json_remove(value, '$.contentHash', '$.counts')"
            );
        } else if (damage === "missing counts") {
            db.exec(
                "UPDATE state SET value=json_remove(value, '$.counts') WHERE region='checkpoint'"
            );
        } else {
            db.prepare("DELETE FROM state WHERE region=?").run(
                damage === "missing remote" ? "remoteDocs" : "docs"
            );
        }

        db.close();
        const repair = open();

        try {
            if (damage === "missing local") {
                await assert.rejects(repair.load(), /Incomplete local/u);
                return;
            }

            if (damage === "missing counts") {
                await assert.rejects(
                    repair.load(),
                    /missing checkpoint row counts/u
                );
                return;
            }

            const { sync: recovered } = await repair.load();

            assert.equal(recovered?.pendingStateTag, stateTag);
            assert.deepEqual(recovered.docs[noteId], sync.docs[noteId]);

            await repair.save({ sync }, new Set([noteId]));
        } finally {
            repair.close();
        }

        const restarted = open();

        try {
            const current = await restarted.load();

            assert.equal(current.sync?.pendingStateTag, undefined);
            assert.deepEqual(
                current.sync?.remoteDocs[noteId],
                sync.remoteDocs[noteId]
            );
        } finally {
            restarted.close();
        }
    });
}
