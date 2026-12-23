import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    DEFAULT_SETTINGS,
    type SyncSettings,
    type StoredClient
} from "sync-client";
import { VaultState } from "./vault-state";
import { NodeFileSystemOperations, ClientPersistence } from "sync-client/node";

interface StateFixture {
    root: string;
    dir: string;
    disk: NodeFileSystemOperations;
    settings: SyncSettings;
    open: () => VaultState;
}

async function fixture(t: TestContext): Promise<StateFixture> {
    const base = await fs.mkdtemp(join(tmpdir(), "vaultlink-state-"));
    t.after(async () => fs.rm(base, { recursive: true, force: true }));

    const root = join(base, "notes");
    const dir = join(root, ".vaultlink");

    await fs.mkdir(dir, { recursive: true });

    const disk = new NodeFileSystemOperations(root);
    const settings = { ...DEFAULT_SETTINGS, token: "private-test-credential" };

    const open = (): VaultState =>
        VaultState.open(dir, settings, disk.verifyRoot);

    return { root, dir, disk, settings, open };
}

test("one writer owns durable receipts and releases its lock on close", async (t) => {
    const { dir, open, settings } = await fixture(t);
    const state = open();
    const sync: NonNullable<StoredClient["sync"]> = {
        vaultKey: "v",
        docs: { id: { path: "x" } },
        remoteDocs: {},
        inFlight: {
            id: {
                kind: "upload",
                baseStateTag: "0:empty",
                requestId: "r",
                path: "x",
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
        (await fs.readFile(join(dir, "state.sqlite"))).includes(settings.token),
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

test("checkpoint loading rejects orphaned rows and malformed regions", async (t) => {
    const { dir, open } = await fixture(t);
    open().close();

    const db = new DatabaseSync(join(dir, "state.sqlite"));
    db.exec("INSERT INTO state VALUES ('docs', 'id', '{}')");
    db.close();

    const orphan = open();

    try {
        await assert.rejects(orphan.load(), /Missing vault checkpoint header/u);
    } finally {
        orphan.close();
    }

    const corrupt = new DatabaseSync(join(dir, "state.sqlite"));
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
    const { root, disk, open } = await fixture(t);
    const state = open();

    try {
        await fs.rename(root, root + "-original");
        await fs.mkdir(root);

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
    const { dir, open } = await fixture(t);
    await fs.symlink(join(dir, "missing"), join(dir, "state.sqlite"));

    assert.throws(open, /Unsupported metadata/);
});

test("JSON host persistence validates the file and preserves the last complete save", async (t) => {
    const { dir } = await fixture(t);
    const file = join(dir, "plugin.json");
    const store = new ClientPersistence(file);

    assert.equal(await store.load(), undefined);

    const data: StoredClient = {
        settings: { token: "host-managed" },
        sync: { vaultKey: "v", docs: {}, remoteDocs: {} }
    };

    await store.save(data);

    const invalid = {
        ...data,

        toJSON(): never {
            throw Error("failed to serialize");
        }
    };

    await assert.rejects(store.save(invalid), /failed to serialize/);
    assert.deepEqual(await fs.readdir(dir), ["plugin.json"]);
    assert.deepEqual(await store.load(), data);

    await fs.writeFile(file, "{");
    await assert.rejects(store.load(), /plugin.json/);

    await fs.unlink(file);
    await fs.symlink(join(dir, "missing"), file);

    await assert.rejects(store.load(), /metadata file/);
    await assert.rejects(store.save(data), /metadata file/);
});

test("a failed receipt transaction rolls back its document and can be retried", async (t) => {
    const { dir, open } = await fixture(t);
    open().close();

    const file = join(dir, "state.sqlite");
    const db = new DatabaseSync(file);
    db.exec(
        "CREATE TRIGGER reject_receipt BEFORE INSERT ON state WHEN NEW.region='inFlight' BEGIN SELECT RAISE(ABORT, 'fault'); END"
    );
    db.close();

    const sync: NonNullable<StoredClient["sync"]> = {
        vaultKey: "v",
        docs: { note: { path: "note" } },
        remoteDocs: {},
        inFlight: {
            note: {
                kind: "upload",
                baseStateTag: "0:empty",
                requestId: "same-request",
                parentVersion: null,
                path: "note"
            }
        }
    };
    const first = open();

    try {
        await assert.rejects(first.save({ sync }), /fault/);
    } finally {
        first.close();
    }

    const repair = new DatabaseSync(file);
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
        const receipt = (await final.load()).sync?.inFlight?.note;

        assert.equal(receipt?.kind, "upload");
        assert.equal(receipt.requestId, "same-request");
    } finally {
        final.close();
    }
});
