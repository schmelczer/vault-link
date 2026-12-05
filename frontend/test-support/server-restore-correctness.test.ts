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
            entries: { [id]: "a.md" }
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
        assert.deepEqual((await f.get("/file-manifest")).entries, {});

        await f.disk.userWrite("new.md", bytes("NEW LOCAL WORK"));
        await f.client.syncLocallyCreatedFile("new.md");
        await f.client.waitUntilFinished();
        const entries = (await f.get("/file-manifest")).entries;
        assert.deepEqual(Object.values(entries), ["new.md"]);
        assert.equal(
            Buffer.from(
                (await f.get("/documents/" + Object.keys(entries)[0]))
                    .contentBase64,
                "base64"
            ).toString(),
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
                entries: { [id]: "a.md" }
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
            const entries = (await f.get("/file-manifest")).entries;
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
                Buffer.from(
                    (await f.get("/documents/" + recovered[0])).contentBase64,
                    "base64"
                ).toString(),
                "UNSENT LOCAL EDIT"
            );
            await f.client.reset();
            assert.deepEqual((await f.get("/file-manifest")).entries, entries);
        } finally {
            await f.dispose();
        }
    });
}
