import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystemOperations, SqlitePersistence } from "sync-client/node";
import { DEFAULT_SETTINGS } from "sync-client";
import { adapterSeeds, compareAdapter } from "../adapter-program";

for (const seed of adapterSeeds) {
    test(`native files and SQLite agree with memory across lost merge replies (seed ${seed})`, async (t) => {
        const root = await mkdtemp(join(tmpdir(), "vaultlink-program-"));
        t.after(async () => rm(root, { recursive: true, force: true }));

        const fs = new NodeFileSystemOperations(root);
        await fs.createDirectory("files");

        const persistence = SqlitePersistence.open(join(root, "state.sqlite"), {
            settings: {
                ...DEFAULT_SETTINGS,
                remoteUri: "http://test",
                isSyncEnabled: true
            },
            verifyRoot: fs.verifyRoot
        });

        try {
            await compareAdapter(
                {
                    fs: new NodeFileSystemOperations(join(root, "files")),
                    persistence
                },
                seed
            );
        } finally {
            persistence.close();
        }
    });
}
