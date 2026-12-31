import "fake-indexeddb/auto";
import { test } from "node:test";
import {
    adapterSeeds,
    compareAdapter
} from "../../sync-client/test/adapter-program";
import { Vault } from "../src/storage";

for (const seed of adapterSeeds) {
    test(`IndexedDB agrees with memory after interrupted merges and reopening the vault (seed ${seed})`, async (t) => {
        const name = crypto.randomUUID();
        let vault = await Vault.open(name);
        t.after(async () => vault.close());

        async function reopen(): Promise<{
            fs: Vault;
            persistence: Vault["persistence"];
            reopen: typeof reopen;
        }> {
            await vault.close();
            vault = await Vault.open(name);

            return { fs: vault, persistence: vault.persistence, reopen };
        }

        await compareAdapter(
            { fs: vault, persistence: vault.persistence, reopen },
            seed
        );
    });
}
