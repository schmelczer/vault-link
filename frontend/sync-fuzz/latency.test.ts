import assert from "node:assert/strict";
import { test } from "node:test";
import { Latency, OrderedDelivery, type Channel } from "./latency.ts";

test("each worker and direction replays its delay stream independently", () => {
    for (const channel of [
        "watcher",
        "http-in",
        "http-out",
        "ws-in",
        "ws-out"
    ] as const) {
        const run = new Latency("A/1"),
            replay = new Latency("A/1");
        const delays: number[] = [];

        for (let ordinal = 1; ordinal <= 256; ordinal++) {
            const delay = run.next(channel);
            delays.push(delay.ms);

            assert.equal(delay.ordinal, ordinal);

            replay.next(channel === "watcher" ? "http-out" : "watcher");
            assert.deepEqual(replay.next(channel), delay);
        }

        const sequence = (seed: string, direction: Channel) => {
            const stream = new Latency(seed);
            return delays.map(() => stream.next(direction).ms);
        };

        assert.notDeepEqual(delays, sequence("B/1", channel));
        assert.notDeepEqual(delays, sequence("A/2", channel));

        if (channel === "watcher") {
            assert(delays.includes(0) && delays.some((ms) => ms >= 100));
        } else {
            assert(delays.every((ms) => ms >= 12 && ms <= 250));
            assert(
                delays.some((ms) => ms >= 100) && delays.some((ms) => ms < 66)
            );
        }
    }
});

test("a quick second frame waits for delivery of its slower predecessor", async () => {
    const stream = new OrderedDelivery();
    const transit = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
    const seen: string[] = [];

    const first = stream.enqueue(transit.promise, async () => {
        seen.push("first");
        await release.promise;

        seen.push("delivered");
    });

    const next = stream.enqueue(Promise.resolve(), () => {
        seen.push("next");
    });

    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, []);

    transit.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(seen, ["first"]);

    release.resolve();
    await Promise.all([first, next, stream.drained]);

    assert.deepEqual(seen, ["first", "delivered", "next"]);
});
