import assert from "node:assert/strict";
import { randomConflict, raceKinds } from "./corpus/recorded-race.ts";
import { overlapPuts } from "./races.ts";
import type { Scenario, Step, ClientAction } from "./types.ts";

// Generate the concrete JSON program up front. The replay engine never calls
// this PRNG. Distinct slots let the oracle compose edits made from stale copies.
export function generate(
    seed: number,
    rounds = 4,
    clients?: number,
    joinFiles?: number,
    fileBytes = 1024
): Scenario {
    let state = seed >>> 0;

    function pick(n: number) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor((state / 2 ** 32) * n);
    }

    function choose<T>(values: readonly T[]): T {
        const value = values[pick(values.length)];
        assert(value !== undefined, "expected a non-empty choice");

        return value;
    }

    pick(256);
    pick(256);

    const names = Array.from(
        { length: clients ?? 2 + pick(4) },
        (_, i) => "C" + i
    );
    names[0] = "A";

    const shared = "shared.md",
        slot = (a: string, v: number) => "[" + a + " version " + v + "]";
    const revisions = new Map<string, number>();

    function edit(actor: string): Step {
        const before = revisions.get(actor) ?? 0;
        revisions.set(actor, before + 1);

        return [
            "edit",
            actor,
            shared,
            slot(actor, before),
            slot(actor, before + 1)
        ];
    }

    const sharedText = () =>
        names
            .map((a) => slot(a, revisions.get(a) ?? 0))
            .join("\n\nBetween these paragraphs is stable text.\n\n");

    const steps: Step[] = [
        ["write", "A", shared, sharedText()],
        ["start", "A"],
        ["settle"]
    ];

    for (const a of names.slice(1)) {
        const count = joinFiles ?? 1 + pick(10);

        for (let i = 0; i < count; i++) {
            const data = Buffer.alloc(fileBytes, pick(256));
            data[0] = 255;
            data.writeUInt16BE(i, 1);

            steps.push([
                "write",
                a,
                a + "-" + i + ".bin",
                { base64: data.toString("base64") }
            ]);
        }
    }

    steps.push(
        ["parallel", names.slice(1).map((a): ClientAction => ["start", a])],
        ["settle"]
    );

    let powerProfile: Scenario["powerProfile"];

    for (let i = 0; i < rounds; i++) {
        const a = choose(names),
            b = choose(names.filter((n) => n !== a));
        const file = a + "-" + i + ".md",
            body = seed + "/" + i + "/" + a;
        let growth: number | undefined = 1;

        switch (pick(16)) {
            case 15:
                // Discover successive filesystem changes asynchronously. A scan
                // may see only the last version or publish both in order.
                growth = undefined;
                steps.push(
                    ["watch", a, "automatic"],
                    ["write", a, file, body],
                    ["atomic", a, file, body + "/updated"],
                    ["watch", a, "manual"]
                );
                break;

            case 0:
                steps.push(
                    ["pause", a],
                    ["write", a, file, body],
                    ["resume", a]
                );
                break;

            case 1:
                steps.push(["kill", a], ["write", a, file, body], ["start", a]);
                break;

            case 2: {
                const tag = "receipt-" + i;

                steps.push(
                    ["arm", a, tag, "after http PUT documents/* 200", "hold"],
                    ["write", a, file, body],
                    ["notify", a, file],
                    ["hit", tag],
                    ["kill", a],
                    ["start", a]
                );
                break;
            }

            case 3:
                steps.push(
                    ["write", a, file, body],
                    ["notify", a, file],
                    ["settle"],
                    ["move", b, file, file + ".moved"],
                    ["notify", b, file + ".moved", file]
                );
                break;

            case 4:
                steps.push(
                    ["server", "kill"],
                    ["write", a, file, body],
                    ["notify", a, file],
                    ["server", "start"],
                    ["reload", b]
                );
                break;

            case 5:
                steps.push(
                    ["write", a, file, body],
                    ["notify", a, file],
                    ["settle"],
                    ["remove", b, file],
                    ["notify", b, file]
                );
                break;

            case 6: {
                growth = undefined;
                steps.push(
                    ["network", a, "offline"],
                    edit(a),
                    ["notify", a, shared],
                    edit(b),
                    ["notify", b, shared],
                    ["network", a, "online"],
                    ["expect", shared, sharedText()]
                );
                break;
            }

            case 7: {
                const tag = "fault-" + i;
                const point = choose([
                    "before fs read " + file,
                    "after metadata save",
                    "before http PUT documents/*"
                ]);

                steps.push(
                    [
                        "arm",
                        a,
                        tag,
                        point,
                        { error: choose(["EIO", "ETIMEDOUT", "ENOSPC"]) }
                    ],
                    ["atomic", a, file, body],
                    ["notify", a, file],
                    ["hit", tag]
                );

                if (pick(2)) {
                    steps.push(["kill", a], ["start", a]);
                }
                break;
            }

            case 8: {
                // Accumulate independent user programs on opposite sides of a
                // partition. Intermediate superseded bytes need never upload.
                growth = undefined;
                steps.push(["kill", a]);

                for (let k = 0; k < 2 + pick(5); k++) {
                    const owner = pick(2) ? a : b,
                        p = file + "-" + k;
                    steps.push(["write", owner, p, body + "/" + k]);

                    if (pick(2)) {
                        steps.push([
                            "atomic",
                            owner,
                            p,
                            body + "/" + k + "/edited"
                        ]);
                    }

                    const move = pick(2);
                    if (move) {
                        steps.push(["move", owner, p, p + ".renamed"]);
                    }

                    if (owner === b) {
                        steps.push(["notify", b, move ? p + ".renamed" : p]);
                    }
                }

                steps.push(["start", a]);
                break;
            }

            case 9: {
                const dir = "empty-" + i;
                growth = 0;

                steps.push(
                    ["mkdir", a, dir],
                    ["notify", a, dir],
                    ["delta", 0],
                    ["rmdir", a, dir],
                    ["notify", a, dir]
                );
                break;
            }

            case 10: {
                powerProfile ??= pick(2) ? "discard" : "sector-prefix";
                const gate = "power-" + i;

                steps.push(
                    ["arm", "server", gate, "before wal sync", "hold"],
                    ["write", a, file, body],
                    ["notify", a, file],
                    ["hit", gate],
                    ["kill", a],
                    ["powerloss", "server"],
                    ["server", "start"],
                    ["start", a]
                );
                break;
            }
            case 12:
            case 13:
            case 14: {
                growth = undefined;
                steps.push(
                    ...randomConflict(
                        choose(raceKinds.slice(1, 4)),
                        a,
                        b,
                        "conflict-" + i,
                        pick(6)
                    )
                );
                break;
            }

            case 11: {
                growth = undefined;
                const first = pick(2) ? a : b,
                    second = first === a ? b : a;
                const gate = (actor: string) => actor + "-put-" + i;

                // Both CAS requests must be prepared against the same parent.
                for (const actor of [a, b]) {
                    steps.push([
                        "arm",
                        actor,
                        gate(actor),
                        "before http PUT documents/*",
                        "defer"
                    ]);
                }

                for (const actor of [a, b]) {
                    steps.push(edit(actor));
                }

                steps.push(
                    [
                        "parallel",
                        [
                            ["notify", a, shared],
                            ["notify", b, shared]
                        ]
                    ],
                    ["hit", gate(a)],
                    ["hit", gate(b)],
                    ...overlapPuts(gate(first), gate(second), "commit-" + i, [
                        [second, "after http PUT documents/* 200"],
                        [first, "after http PUT documents/* 200"]
                    ]),
                    ["drain"],
                    ["expect", shared, sharedText()]
                );
                break;
            }
        }

        steps.push(growth === undefined ? ["settle"] : ["delta", growth]);
    }

    steps.push(
        ["parallel", names.map((a): ClientAction => ["reload", a])],
        ["start", "Fresh"],
        ["quiet"]
    );

    return {
        version: 1,
        idSeed: seed,
        latency: "wan",
        ...(powerProfile && { powerProfile }),
        steps
    };
}
