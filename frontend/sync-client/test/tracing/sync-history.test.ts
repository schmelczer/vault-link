import { parseRelativePath } from "../../src/domain";
import assert from "node:assert/strict";
import { test } from "node:test";
import { HISTORY_MERGE_INTERVAL_MS } from "../../src/consts";
import { Logger } from "../../src/tracing/logger";
import {
    historyView,
    SyncHistory,
    SyncStatus,
    SyncType,
    type HistoryEntry
} from "../../src/tracing/sync-history";

test("history views stay live while readers cannot change recorded edits", () => {
    const history = new SyncHistory(new Logger());
    const view = historyView(history);
    const relativePath = parseRelativePath("note.md");

    history.addHistoryEntry({
        status: SyncStatus.SUCCESS,
        origin: "local",
        timestamp: new Date(42),
        details: { type: SyncType.UPDATE, relativePath }
    });

    const [entry] = view.entries;
    assert(entry);
    entry.timestamp.setTime(0);
    Reflect.set(entry.details, "relativePath", "other.md");
    Reflect.set(view.stats, "success", 0);
    Reflect.set(view.entries, "length", 0);

    assert.equal(view.stats.success, 1);
    assert.equal(view.entries[0], entry);
    assert.equal(entry.timestamp.getTime(), 42);
    assert.equal(entry.details.relativePath, relativePath);
});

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
            origin: "local",
            details: {
                type: SyncType.UPDATE,
                relativePath: parseRelativePath(relativePath)
            }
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

test("only consecutive edits merge at the exact history interval", () => {
    const history = new SyncHistory(new Logger());

    function update(relativePath: string, time: number): void {
        history.addHistoryEntry({
            status: SyncStatus.SUCCESS,
            origin: "local",
            timestamp: new Date(time),
            details: {
                type: SyncType.UPDATE,
                relativePath: parseRelativePath(relativePath)
            }
        });
    }

    update("a.md", 0);
    update("a.md", HISTORY_MERGE_INTERVAL_MS);
    update("b.md", HISTORY_MERGE_INTERVAL_MS);
    update("a.md", 2 * HISTORY_MERGE_INTERVAL_MS);

    assert.deepEqual(
        history.entries.map((entry) => entry.details.relativePath),
        ["a.md", "b.md", "a.md"]
    );
    assert.equal(
        history.entries[2]?.timestamp.getTime(),
        HISTORY_MERGE_INTERVAL_MS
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
        error: {
            kind: "unexpected",
            action: "inspectLogs",
            retry: "automatic"
        },
        details: {
            type: SyncType.CREATE,
            relativePath: parseRelativePath("a.md")
        }
    });

    assert.deepEqual(events, [
        [{ success: 0, error: 1 }, undefined, undefined]
    ]);
    assert.deepEqual(history.stats, { success: 0, error: 1 });
    assert.deepEqual(history.entries, []);
});
