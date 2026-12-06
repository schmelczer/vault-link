import assert from "node:assert/strict";
import { test } from "node:test";
import { readdir, copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fixture, bytes, randomUUID } from "./sync-server-fixture";

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function backupDatabase(f: Fixture): Promise<string> {
    const vaults = join(f.server.databaseDirectory, "vaults");
    const db = join(
        vaults,
        (await readdir(vaults)).find((p) => p.endsWith(".sqlite"))!
    );
    execFileSync("python3", [
        "-c",
        "import sqlite3,sys; s=sqlite3.connect(sys.argv[1]); d=sqlite3.connect(sys.argv[2]); s.backup(d); d.close(); s.close()",
        db,
        db + ".backup"
    ]);
    return db;
}

async function restoreDatabase(f: Fixture, db: string): Promise<void> {
    await f.server.crash();
    await copyFile(db + ".backup", db);
    await rm(db + "-wal", { force: true });
    await rm(db + "-shm", { force: true });
    await f.server.restart();
}

test("a clean document absent from a restored backup does not block subsequent uploads", async () => {
    const f = await fixture();
    try {
        await f.client.start();
        await f.client.setSetting("isSyncEnabled", false);
        const db = await backupDatabase(f);
        const id = randomUUID();
        await f.put("/documents/" + id, f.content("AFTER BACKUP"));
        await f.put("/file-manifest", {
            requestId: randomUUID(),
            parentFileManifestId: 0,
            changes: { [id]: "a.md" }
        });
        await f.client.setSetting("isSyncEnabled", true);
        await f.client.setSetting("isSyncEnabled", false);
        assert.equal(
            Buffer.from((await f.disk.read("a.md"))!.content).toString(),
            "AFTER BACKUP"
        );

        await restoreDatabase(f, db);
        await f.client.setSetting("isSyncEnabled", true);
        assert.equal(await f.disk.read("a.md"), undefined);
        assert.deepEqual((await f.getManifest()).entries, {});

        await f.disk.userWrite("new.md", bytes("NEW LOCAL WORK"));
        await f.client.syncLocallyCreatedFile("new.md");
        await f.client.waitUntilFinished();
        const entries = (await f.getManifest()).entries;
        assert.deepEqual(Object.values(entries), ["new.md"]);
        assert.equal(
            await f.getDocumentText(Object.keys(entries)[0]),
            "NEW LOCAL WORK"
        );
    } finally {
        await f.dispose();
    }
});

for (const protection of ["ignored", "oversized"] as const) {
    test(`dirty ${protection} content survives a restore and resumes syncing after reopening`, async () => {
        const f = await fixture();
        try {
            const id = randomUUID();
            const base = await f.put("/documents/" + id, f.content("BASE"));
            await f.put("/file-manifest", {
                requestId: randomUUID(),
                parentFileManifestId: 0,
                changes: { [id]: "a.md" }
            });
            await f.client.start();
            await f.client.setSetting("isSyncEnabled", false);
            const db = await backupDatabase(f);
            await f.put(
                "/documents/" + id,
                f.content("ABANDONED BRANCH", base.vaultUpdateId)
            );
            await f.client.setSetting("isSyncEnabled", true);
            await f.client.setSetting("isSyncEnabled", false);
            await f.disk.userWrite("a.md", bytes("UNSENT LOCAL EDIT"));
            await f.client.syncLocallyUpdatedFile({ relativePath: "a.md" });
            if (protection === "ignored") {
                await f.client.setSetting("ignorePatterns", ["a.md"]);
            } else {
                await f.client.setSetting("maxFileSizeMB", 0);
            }

            await restoreDatabase(f, db);
            await f.client.setSetting("isSyncEnabled", true);
            assert.equal(
                Buffer.from((await f.disk.read("a.md"))!.content).toString(),
                "UNSENT LOCAL EDIT"
            );
            await f.reopenClient();
            await f.client.start();
            if (protection === "ignored") {
                await f.client.setSetting("ignorePatterns", []);
            } else {
                await f.client.setSetting("maxFileSizeMB", 10);
            }
            const entries = (await f.getManifest()).entries;
            assert.equal(entries[id], "a.md");
            assert.equal(
                Buffer.from((await f.disk.read("a.md"))!.content).toString(),
                "BASE"
            );
            const recovered = Object.keys(entries).filter(
                (other) => other !== id
            );
            assert.equal(recovered.length, 1);
            assert.equal(
                Buffer.from(
                    (await f.disk.read(entries[recovered[0]]))!.content
                ).toString(),
                "UNSENT LOCAL EDIT"
            );
            assert.equal(
                await f.getDocumentText(recovered[0]),
                "UNSENT LOCAL EDIT"
            );
            await f.client.reset();
            assert.deepEqual((await f.getManifest()).entries, entries);
        } finally {
            await f.dispose();
        }
    });
}

test("restoring a vault preserves prefix checkpoints and rejects retries from a replaced event", async () => {
    const f = await fixture();
    try {
        const url = f.url + "/documents/" + randomUUID();
        async function push(
            payload: ReturnType<typeof f.content>,
            checkpoint?: string
        ) {
            return fetch(url, {
                method: "PUT",
                headers: {
                    ...f.headers,
                    ...(checkpoint
                        ? { "X-Vault-Link-History": checkpoint }
                        : {})
                },
                body: JSON.stringify(payload)
            });
        }
        const first = await push(f.content("prefix"));
        assert.equal(first.status, 200);
        const prefix = first.headers.get("X-Vault-Link-History");
        assert.ok(prefix);
        const firstVersion = (await first.json()).vaultUpdateId;
        const database = await backupDatabase(f);
        const original = f.content("discarded", firstVersion);
        const old = await push(original, prefix);
        assert.equal(old.status, 200);
        const discarded = old.headers.get("X-Vault-Link-History");
        assert.ok(discarded);
        const reusedId = (await old.json()).vaultUpdateId;
        // This accepted request could be replayed against the same numeric parent after restore.
        const retry = f.content("lost acknowledgement", reusedId);
        assert.equal((await push(retry, discarded)).status, 200);

        await restoreDatabase(f, database);
        const replacement = await push(
            f.content("replacement", firstVersion),
            prefix
        );
        assert.equal(replacement.status, 200);
        assert.equal((await replacement.json()).vaultUpdateId, reusedId);
        const checkpoint = replacement.headers.get("X-Vault-Link-History");
        assert.ok(checkpoint);
        assert.notEqual(checkpoint, discarded);

        const rejected = await push(retry, discarded);
        assert.equal(rejected.status, 409);
        assert.equal(
            rejected.headers.get("X-Vault-Link-History-Mismatch"),
            "1"
        );
        const conflict = await rejected.json();
        assert.equal(conflict.errorType, "ServerHistoryChanged");
        assert.match(conflict.message, /checkpoint.*vault's history/);
        assert.match(conflict.message, /fresh vault snapshot/);
        const history = await f.get("/events-since?after=" + reusedId);
        assert.deepEqual(history, {
            headEventId: reusedId,
            endEventId: reusedId,
            events: []
        });
        const head = await fetch(url + "/metadata", {
            headers: { ...f.headers, "X-Vault-Link-History": prefix }
        });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("X-Vault-Link-History"), checkpoint);
        const headMeta = await head.json();
        const contentRes = await fetch(
            url + "/versions/" + headMeta.vaultUpdateId + "/content",
            { headers: { ...f.headers, "X-Vault-Link-History": prefix } }
        );
        assert.equal(contentRes.status, 200);
        assert.equal(
            Buffer.from(await contentRes.arrayBuffer()).toString(),
            "replacement"
        );
    } finally {
        await f.dispose();
    }
});
