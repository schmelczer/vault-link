import { test } from "node:test";
import assert from "node:assert/strict";
import Watcher from "watcher";
import { Logger } from "sync-client";
import { watchVault } from "../src/file-watcher";

test("watcher recovery requests a fresh scan and shutdown cancels pending retries", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const watchers: Watcher[] = [];

    t.mock.method(Watcher.prototype, "watch", async function (this: Watcher) {
        watchers.push(this);
    });

    const status: boolean[] = [];
    const updates: string[][] = [];
    let scans = 0;

    const stop = watchVault(
        "/vault",
        {
            logger: new Logger(0),
            requestSync: () => {
                scans++;
            },
            syncLocallyUpdatedFiles: (paths) => {
                updates.push([...paths]);
            }
        },
        [],
        (ready) => {
            status.push(ready);
        }
    );
    t.after(stop);

    assert.ok(watchers[0]);
    watchers[0].emit("ready");
    watchers[0].emit("all", "change", "/vault/notes/A.md");
    watchers[0].emit("error", Error("watch limit"));
    t.mock.timers.tick(3000);

    assert.ok(watchers[1]);
    watchers[1].emit("ready");
    watchers[1].emit("error", Error("watch limit"));

    stop();
    t.mock.timers.tick(3000);

    assert.deepEqual(status, [true, false, true, false]);
    assert.deepEqual(updates, [["notes/A.md"]]);
    assert.equal(scans, 2);
    assert.equal(watchers.length, 2);
});
