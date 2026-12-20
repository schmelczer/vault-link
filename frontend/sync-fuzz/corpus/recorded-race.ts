import assert from "node:assert/strict";
import { interleavings, overlapPuts } from "../races.ts";
import type { ClientAction, Scenario, Step, SchedulePoint } from "../types.ts";

export const raceKinds = [
    "disjoint",
    "binary",
    "overlap",
    "delete-edit",
    "create-create",
    "delete-delete"
] as const;
export type RaceKind = (typeof raceKinds)[number];

function lanes(...actors: string[]): SchedulePoint[][] {
    return actors.map((actor) => [
        [actor, "deliver http PUT documents/*"],
        [actor, "after http PUT documents/* 200"]
    ]);
}

const base = "Left.\n\nKeep this paragraph.\n\nRight.";

const initialText = (kind: RaceKind) =>
    kind === "overlap" ? "Due Monday" : base;

export function raceSteps(
    kind: RaceKind,
    a: string,
    b: string,
    path: string,
    tag: string,
    order?: SchedulePoint[]
): Step[] {
    const left = tag + "-left",
        right = tag + "-right";
    const points = order ?? lanes(a, b).flat();
    const [first, second] = points;
    assert(first && second, "a race requires two writers");

    const gate = (name: string) => (name === a ? left : right);
    const window: Step[] =
        order && second[1].startsWith("deliver ")
            ? overlapPuts(
                  gate(first[0]),
                  gate(second[0]),
                  tag + "-commit",
                  points.slice(2)
              )
            : [
                  ["schedule", order ? "replay" : "record", points],
                  ["release", left],
                  ["release", right]
              ];

    let edits: Step[];
    let merged: string | undefined;

    if (kind === "overlap") {
        edits = [
            ["edit", a, path, "Monday", "Tuesday"],
            ["edit", b, path, "Monday", "Friday"]
        ];
        merged = "Due Friday Tuesday";
    } else if (kind === "disjoint") {
        edits = [
            ["edit", a, path, "Left.", "Changed left."],
            ["edit", b, path, "Right.", "Changed right."]
        ];
        merged = "Changed left.\n\nKeep this paragraph.\n\nChanged right.";
    } else {
        edits = [
            kind === "delete-edit" || kind === "delete-delete"
                ? ["remove", a, path]
                : ["write", a, path, "replacement A"],
            kind === "delete-delete"
                ? ["remove", b, path]
                : ["write", b, path, "replacement B"]
        ];
    }

    return [
        ["arm", a, left, "before http PUT documents/*", "defer"],
        ["arm", b, right, "before http PUT documents/*", "defer"],
        ...edits,
        [
            "parallel",
            [
                ["notify", a, path],
                ["notify", b, path]
            ]
        ],

        ["hit", left],
        ["hit", right],
        ...window,

        ["drain"],
        ...(merged === undefined ? [] : [["expect", path, merged] as Step]),
        ["settle"]
    ];
}

function competingWrites(kind: RaceKind, order?: SchedulePoint[]): Scenario {
    const path = kind === "binary" ? "note.bin" : "note.md";

    return {
        version: 1,
        steps: [
            // Initialize the vault so the WAL gate holds a document commit.
            [
                "write",
                "A",
                kind === "create-create" ? "existing.md" : path,
                initialText(kind)
            ],
            ["start", "A"],
            ["settle"],
            ["start", "B"],
            ["settle"],

            ...raceSteps(kind, "A", "B", path, "race", order),
            ...(kind === "delete-edit"
                ? []
                : [["events", kind === "delete-delete" ? 2 : 3] as Step]),

            ["start", "Fresh"],
            ["quiet"]
        ]
    };
}

export function* competingWriteOrders(kind: RaceKind = "disjoint") {
    for (const order of interleavings(lanes("A", "B"))) {
        yield competingWrites(kind, order);
    }
}

const writers = ["A", "B", "C"];

function threeWriters(window: Step[]): Scenario {
    const path = "three.bin";
    const steps: Step[] = [
        ["write", "A", path, "common"],
        ["start", "A"],
        ["settle"],

        [
            "parallel",
            [
                ["start", "B"],
                ["start", "C"]
            ]
        ],
        ["settle"]
    ];

    for (const actor of writers) {
        steps.push(
            ["arm", actor, actor, "before http PUT documents/*", "defer"],
            ["write", actor, path, "version " + actor]
        );
    }

    steps.push([
        "parallel",
        writers.map((actor): ClientAction => ["notify", actor, path])
    ]);

    for (const actor of writers) {
        steps.push(["hit", actor]);
    }

    steps.push(
        ...window,
        ["drain"],
        ["settle"],

        ["events", 4],
        ["start", "Fresh"],
        ["quiet"]
    );

    return { version: 1, steps };
}

// All 6!/(2!^3) logical request delivery and client-visible reply orders.
export function* threeWriterOrders(): Generator<Scenario> {
    for (const order of interleavings(lanes(...writers))) {
        yield threeWriters([
            ["schedule", "replay", order],
            ...writers.map((actor): Step => ["release", actor])
        ]);
    }
}

// Force all three transactions past their read-side checks while the first
// commit is blocked. Enumerate both the preparation order and the reply order.
export function* threePreparedWriterOrders(): Generator<Scenario> {
    const permutations = [...interleavings(writers.map((actor) => [actor]))];

    for (const [first, ...rest] of permutations) {
        assert(first);

        for (const replies of permutations) {
            const window: Step[] = [
                ["arm", "server", "commit", "before wal sync", "hold"],
                [
                    "schedule",
                    "replay",
                    replies.map(
                        (actor): SchedulePoint => [
                            actor,
                            "after http PUT documents/* 200"
                        ]
                    )
                ],
                ["release", first],
                ["hit", "commit"]
            ];

            for (const actor of rest) {
                window.push(["release", actor], ["server-prepared", actor]);
            }

            window.push(["release", "commit"]);
            yield threeWriters(window);
        }
    }
}

export function randomConflict(
    kind: RaceKind,
    a: string,
    b: string,
    tag: string,
    order: number
): Step[] {
    const path = tag + (kind === "binary" ? ".bin" : ".md");
    const orders = [...interleavings(lanes(a, b))];

    return [
        ["write", a, path, initialText(kind)],
        ["notify", a, path],
        ["settle"],
        ...raceSteps(kind, a, b, path, tag, orders[order])
    ];
}

export default competingWrites("disjoint");
