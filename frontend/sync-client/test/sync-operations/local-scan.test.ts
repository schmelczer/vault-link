import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryDisk } from "../../../test-support/storage";
import { createEmptySyncState } from "../../src/persistence/store";
import {
    LocalEventType,
    LocalScanner
} from "../../src/sync-operations/local-scan";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("LocalScanner", () => {
    it("skips reading unchanged files using stat.fingerprint on subsequent full scans", async () => {
        const disk = new MemoryDisk();
        await disk.userWrite("a.md", bytes("alpha"));
        await disk.userWrite("b.md", bytes("beta"));

        const readPaths: string[] = [];
        disk.boundary = (label): void => {
            if (label.startsWith("read:snapshot:")) {
                readPaths.push(label.slice("read:snapshot:".length));
            }
        };

        const scanner = new LocalScanner(disk, {
            isIgnored: (): boolean => false,
            isOversized: (): boolean => false
        });
        const first = await scanner.scanFull(createEmptySyncState("test"));
        assert.deepEqual(readPaths.sort(), ["a.md", "b.md"]);

        readPaths.length = 0;
        const second = await scanner.scanFull(first.state);
        assert.deepEqual(readPaths, []);

        // Modifying only b.md reads only b.md.
        await disk.userWrite("b.md", bytes("beta-v2"));
        await scanner.scanFull(second.state);
        assert.deepEqual(readPaths, ["b.md"]);
    });

    it("handles routine content edits via scanTargeted without listing the vault, and escalates on creates/deletes", async () => {
        const disk = new MemoryDisk();
        await disk.userWrite("a.md", bytes("v1"));
        await disk.userWrite("b.md", bytes("stay"));

        const scanner = new LocalScanner(disk, {
            isIgnored: (): boolean => false,
            isOversized: (): boolean => false
        });
        const initial = await scanner.scanFull(createEmptySyncState("test"));

        let listed = false;
        const readPaths: string[] = [];
        disk.boundary = (label): void => {
            if (label.startsWith("read:list:")) {
                listed = true;
            } else if (label.startsWith("read:snapshot:")) {
                readPaths.push(label.slice("read:snapshot:".length));
            }
        };

        await disk.userWrite("a.md", bytes("v2"));
        const targeted = await scanner.scanTargeted(
            initial.state,
            new Set(["a.md"]),
            initial.ignoredFiles
        );
        assert.ok(targeted);
        assert.equal(listed, false);
        assert.deepEqual(readPaths, ["a.md"]);
        assert.equal(targeted.snapshots.has("a.md"), true);

        // Escalate to full scan when a dirty path was deleted.
        await disk.userDelete("a.md");
        const escalated = await scanner.scanTargeted(
            targeted.state,
            new Set(["a.md"]),
            initial.ignoredFiles
        );
        assert.equal(escalated, undefined);
    });

    it("binds Create.documentId and folder Move events at scan time", async () => {
        const disk = new MemoryDisk();
        await disk.userWrite("folder/a.md", bytes("alpha"));
        const state = createEmptySyncState("test");
        state.pendingEvents = [
            {
                type: LocalEventType.Create,
                path: "folder/a.md",
                documentId: "explicit-id",
                changeId: "c1"
            }
        ];

        const scanner = new LocalScanner(disk, {
            isIgnored: (): boolean => false,
            isOversized: (): boolean => false
        });
        const first = await scanner.scanFull(state);
        assert.equal(first.state.docs["explicit-id"]?.path, "folder/a.md");
        assert.deepEqual([...first.consumedEventIds], ["c1"]);

        await disk.userRename("folder/a.md", "moved/a.md");
        const withMove = structuredClone(first.state);
        withMove.pendingEvents = [
            {
                type: LocalEventType.Move,
                oldPath: "folder",
                relativePath: "moved",
                changeId: "m1"
            }
        ];
        const second = await scanner.scanFull(withMove);
        assert.equal(second.state.docs["explicit-id"]?.path, "moved/a.md");
    });
});
