import assert from "node:assert/strict";
import { fixture } from "./sync-fixture";
(async () => {
    const f = await fixture(
        {},
        {
            getEvents: async () => ({
                headEventId: 0,
                endEventId: 0,
                events: []
            })
        }
    );
    let delivered = 0;
    f.loop.onRemainingOperationsCountChanged.add(() => {
        throw new Error("observer failure");
    });
    f.loop.onRemainingOperationsCountChanged.add(async () => {
        throw new Error("async observer failure");
    });
    f.loop.onRemainingOperationsCountChanged.add(() => {
        delivered++;
    });
    try {
        f.loop.start();
        await f.loop.waitUntilFinished();
        const before = delivered;
        f.loop.requestSync();
        await f.loop.waitUntilFinished();
        assert(delivered > before, "Background sync must remain usable");
    } finally {
        await f.loop.stop();
    }
})();
