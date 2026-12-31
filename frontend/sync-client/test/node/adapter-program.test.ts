import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystemOperations, ClientPersistence } from "sync-client/node";
import { adapterSeeds, compareAdapter } from "../adapter-program";

for (const seed of adapterSeeds) {
    test(`native files and checkpoint logs agree with memory across lost merge replies (seed ${seed})`, async (t) => {
        const root = await mkdtemp(join(tmpdir(), "vaultlink-program-"));
        t.after(async () => rm(root, { recursive: true, force: true }));

        const fs = new NodeFileSystemOperations(root);
        await fs.createDirectory("files");

        await compareAdapter(
            {
                fs: new NodeFileSystemOperations(join(root, "files")),
                persistence: new ClientPersistence(
                    join(root, "checkpoint.json")
                )
            },
            seed
        );
    });
}
