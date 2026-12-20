import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryDisk } from "../test-helpers";
import { createEmptySyncState } from "../../src/persistence/store";
import { scanLocal } from "../../src/sync-operations/local-scan";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const allowAll = {
    isIgnored: (): boolean => false,
    isOversized: (): boolean => false
};

describe("scanLocal", () => {
    it("skips reading unchanged files using stat.fingerprint across scans and restarts", async () => {
        const disk = new MemoryDisk();
        await disk.userWrite("a.md", bytes("alpha"));
        await disk.userWrite("b.md", bytes("beta"));

        const readPaths: string[] = [];

        disk.boundary = (label): void => {
            if (label.startsWith("read:snapshot:")) {
                readPaths.push(label.slice("read:snapshot:".length));
            }
        };

        const first = await scanLocal(
            disk,
            allowAll,
            createEmptySyncState("test")
        );

        assert.deepEqual(readPaths.sort(), ["a.md", "b.md"]);

        readPaths.length = 0;

        const second = await scanLocal(disk, allowAll, first.state);
        assert.deepEqual(readPaths, []);

        // Explicitly dirty paths bypass fingerprint cache even if stat didn't change.
        await scanLocal(disk, allowAll, second.state, new Set(["a.md"]));
        assert.deepEqual(readPaths, ["a.md"]);

        readPaths.length = 0;

        // Modifying only b.md reads only b.md.
        await disk.userWrite("b.md", bytes("beta-v2"));
        await scanLocal(disk, allowAll, second.state);

        assert.deepEqual(readPaths, ["b.md"]);
    });

    it("infers moves by unique content hash to preserve document IDs", async () => {
        const disk = new MemoryDisk();
        await disk.userWrite("folder/a.md", bytes("alpha"));

        const first = await scanLocal(
            disk,
            allowAll,
            createEmptySyncState("test"),
            undefined,
            undefined,
            () => "doc-1"
        );

        assert.equal(first.state.docs["doc-1"]?.path, "folder/a.md");

        await disk.userRename("folder/a.md", "moved/a.md");

        const second = await scanLocal(
            disk,
            allowAll,
            first.state,
            undefined,
            undefined,
            () => "doc-2"
        );

        assert.equal(second.state.docs["doc-1"]?.path, "moved/a.md");
        assert.equal(second.state.docs["doc-2"], undefined);
    });
});
