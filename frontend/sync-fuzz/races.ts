import type { Scenario, SchedulePoint, Step } from "./types.ts";

// Enumerate every merge that preserves the program order within each lane.
export function* interleavings<T>(lanes: T[][]): Generator<T[]> {
    if (lanes.every((lane) => lane.length === 0)) {
        yield [];
        return;
    }

    for (const [index, lane] of lanes.entries()) {
        if (!lane.length) {
            continue;
        }

        const head = lane.slice(0, 1);
        const rest = lanes.map((other, i) =>
            i === index ? other.slice(1) : other
        );

        for (const tail of interleavings(rest)) {
            yield [...head, ...tail];
        }
    }
}

// Both PUTs have already stopped at named before-request gates. Keep the first
// transaction open until the second has passed the server's read-side checks.
export function overlapPuts(
    first: string,
    second: string,
    commit: string,
    replies: SchedulePoint[]
): Step[] {
    return [
        ["arm", "server", commit, "before wal sync", "hold"],
        ["schedule", "replay", replies],
        ["release", first],
        ["hit", commit],
        ["release", second],
        ["server-prepared", second],
        ["release", commit]
    ];
}

// Walk windows lazily. Independent windows form a Cartesian product without
// allocating all permutations in memory.
export function* exploreSchedules(
    trace: Scenario,
    start = 0
): Generator<Scenario> {
    const i = trace.steps.findIndex(
        ([op], index) => index >= start && op === "schedule"
    );

    if (i < 0) {
        yield trace;
        return;
    }

    const window = trace.steps[i];
    if (window?.[0] !== "schedule") {
        throw Error("invalid schedule");
    }

    const lanes = new Map<string, SchedulePoint[]>();

    for (const [name, pattern] of window[2]) {
        const lane = lanes.get(name) ?? [];
        lane.push([name, pattern]);
        lanes.set(name, lane);
    }

    for (const order of interleavings([...lanes.values()])) {
        const steps = trace.steps.slice();
        steps[i] = ["schedule", "replay", order];
        yield* exploreSchedules({ ...trace, steps }, i + 1);
    }
}
