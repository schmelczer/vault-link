import assert from "node:assert/strict";
import { test } from "node:test";
import { LogicalClock } from "./clock.ts";
import { BoundarySchedule } from "./schedule.ts";
import { exploreSchedules } from "./races.ts";
import { validate } from "./scenario.ts";
import race, {
    competingWriteOrders,
    threeWriterOrders,
    threePreparedWriterOrders,
    raceKinds
} from "./corpus/recorded-race.ts";
import type { Scenario } from "./types.ts";

test("replay waits for a late arrival and for the previous HTTP delivery to finish", async () => {
    const releases: string[] = [];
    const committed = Promise.withResolvers<void>();

    const scheduler = new BoundarySchedule(
        [
            ["A", "a"],
            ["B", "b"]
        ],
        "replay",
        async (_, label) => {
            releases.push(label);

            if (label === "a") {
                await committed.promise;
            }
        }
    );

    scheduler.arrive(1, "b");
    assert.deepEqual(releases, []);

    scheduler.arrive(0, "a");
    assert.deepEqual(releases, ["a"]);

    committed.resolve();
    await scheduler.done;

    assert.deepEqual(releases, ["a", "b"]);
});

test("record captures the observed order and replay rejects a different operation at the same wildcard", async () => {
    const order: number[] = [];

    const schedule = new BoundarySchedule(
        [
            ["A", "*"],
            ["B", "*"]
        ],
        "record",
        async (index) => {
            order.push(index);
        }
    );

    schedule.arrive(1, "later actor");
    schedule.arrive(0, "first actor");

    await schedule.done;
    assert.deepEqual(order, [1, 0]);

    const replay = new BoundarySchedule(
        [["B", "*", "later actor"]],
        "replay",
        async () => assert.fail("unexpected grant")
    );

    replay.arrive(0, "different");
    await assert.rejects(replay.done, /scheduled operation diverged/);
});

test("exploration enumerates the Cartesian product of all lane-preserving orders", () => {
    const one = [...exploreSchedules(race)];

    assert.equal(one.length, 6);
    assert.equal(
        new Set(one.map((program) => JSON.stringify(program))).size,
        6
    );

    for (const program of one) {
        validate(program);
    }

    const trace: Scenario = {
        version: 1,
        steps: [...race.steps, ...race.steps]
    };

    assert.equal([...exploreSchedules(trace)].length, 36);
});

test("the client clock orders equal deadlines, executes cancellations, and can defer one callback", async () => {
    const observed: string[] = [];
    const gate = Promise.withResolvers<void>();
    const clock = new LogicalClock((label) =>
        label === "before timer deadline 10" ? gate.promise : undefined
    );
    const signal = clock.timeoutSignal(10);
    const cancel = clock.every(5, () => observed.push("interval"));

    clock.after(10, () => {
        observed.push("once");
        cancel();
    });

    await clock.tick(9);
    assert.deepEqual(observed, ["interval"]);

    await clock.tick(1);

    assert.deepEqual(observed, ["interval", "interval", "once"]);
    assert(!signal.aborted);

    gate.resolve();
    await Promise.resolve();

    assert.equal(signal.reason.name, "TimeoutError");

    await clock.tick(100);
    assert.equal(observed.length, 3);
});

test("overlapping two-writer histories require server-side preparation while the winning commit is blocked", () => {
    const orders = raceKinds.flatMap((kind) => [...competingWriteOrders(kind)]);
    assert.equal(orders.length, raceKinds.length * 6);

    const overlaps = orders.filter((s) =>
        s.steps.some(([op]) => op === "server-prepared")
    );

    assert.equal(overlaps.length, raceKinds.length * 4);

    for (const trace of overlaps) {
        validate(trace);

        const steps = trace.steps;
        const wait = steps.findIndex(([op]) => op === "server-prepared");
        const command = steps[wait];
        assert(command?.[0] === "server-prepared");
        const losingGate = command[1];

        assert.deepEqual(steps.slice(wait - 2, wait), [
            ["hit", "race-commit"],
            ["release", losingGate]
        ]);
        assert.deepEqual(steps[wait + 1], ["release", "race-commit"]);
    }
});

test("three competing writers explore all 90 distinct lane-preserving orders", () => {
    const windows = new Set<string>();

    for (const trace of threeWriterOrders()) {
        validate(trace);

        const window = trace.steps.find((s) => s[0] === "schedule");
        assert(window && window[0] === "schedule");

        for (const actor of ["A", "B", "C"]) {
            assert.deepEqual(
                window[2].filter((p) => p[0] === actor).map((p) => p[1]),
                [
                    "deliver http PUT documents/*",
                    "after http PUT documents/* 200"
                ]
            );
        }

        windows.add(JSON.stringify(window[2]));
    }

    assert.equal(windows.size, 90);
});

test("three server preparations overlap for every request permutation and every reply permutation", () => {
    const pairs = new Set<string>();

    for (const trace of threePreparedWriterOrders()) {
        validate(trace);

        const waits = trace.steps.filter((s) => s[0] === "server-prepared");
        assert.equal(waits.length, 2);

        const releases = trace.steps
            .filter((s) => s[0] === "release")
            .map((s) => s[1]);

        assert.deepEqual(
            waits.map((s) => s[1]),
            releases.slice(1, 3)
        );
        assert.equal(releases.at(-1), "commit");

        const window = trace.steps.find((s) => s[0] === "schedule");
        assert(window && window[0] === "schedule");

        pairs.add(JSON.stringify([releases.slice(0, 3), window[2]]));
    }

    assert.equal(pairs.size, 36);
});
