import assert from "node:assert/strict";
import { test } from "node:test";
import { Logger } from "../../src/tracing/logger";
import {
    SyncHistory,
    SyncStatus,
    SyncType,
    type HistoryEntry
} from "../../src/tracing/sync-history";

test("history events identify both replaced and evicted entries", () => {
    const history = new SyncHistory(new Logger(), 2);
    const rows: HistoryEntry[] = [];
    const removedPaths: string[] = [];

    history.onHistoryUpdated.add((_, entry, removed) => {
        if (removed) {
            removedPaths.push(removed.details.relativePath);
            rows.splice(rows.indexOf(removed), 1);
        }

        if (entry) {
            rows.unshift(entry);
        }
    });

    for (const relativePath of ["a.md", "b.md", "a.md", "c.md"]) {
        history.addHistoryEntry({
            status: SyncStatus.SUCCESS,
            message: relativePath,
            details: { type: SyncType.UPDATE, relativePath }
        });

        assert.deepEqual(rows, history.entries);
    }

    assert.deepEqual(history.stats, { success: 4, error: 0 });
    assert.deepEqual(removedPaths, ["a.md", "b.md"]);
    assert.deepEqual(
        rows.map((entry) => entry.details.relativePath),
        ["c.md", "a.md"]
    );
});

test("a disabled history still counts operations without retaining rows", () => {
    const history = new SyncHistory(new Logger(), 0);
    const events: unknown[] = [];
    history.onHistoryUpdated.add((...event) => {
        events.push(event);
    });

    history.addHistoryEntry({
        status: SyncStatus.ERROR,
        message: "failed",
        details: { type: SyncType.CREATE, relativePath: "a.md" }
    });

    assert.deepEqual(events, [
        [{ success: 0, error: 1 }, undefined, undefined]
    ]);
    assert.deepEqual(history.stats, { success: 0, error: 1 });
    assert.deepEqual(history.entries, []);
});

test("manifest history includes moves, deletions, creations and in-place writes", () => {
    const history = new SyncHistory(new Logger());

    history.recordManifestApplication(
        {
            a: { path: "old" },
            b: { path: "gone" },
            c: { path: "same" },
            d: { path: "untouched" }
        },
        {
            a: { path: "new" },
            b: {},
            c: { path: "same" },
            d: { path: "untouched" },
            e: { path: "added" }
        },
        new Set(["c", "e"])
    );

    assert.deepEqual(
        history.entries.map((entry) => entry.details),
        [
            { type: SyncType.CREATE, relativePath: "added" },
            { type: SyncType.UPDATE, relativePath: "same" },
            { type: SyncType.DELETE, relativePath: "gone" },
            { type: SyncType.MOVE, relativePath: "new", movedFrom: "old" }
        ]
    );
});
