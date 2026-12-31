import assert from "node:assert/strict";
import { randomConflict, raceKinds } from "./corpus/recorded-race.ts";
import {
    concurrentEdits,
    editDuringApply,
    moveTree,
    namespaceRace,
    partitionedMove,
    pendingRounds,
    streamingEdit
} from "./histories.ts";
import {
    timedEdit,
    VaultProgram,
    cursorReuse,
    interruptedTree
} from "./stateful.ts";
import { recoveryChain } from "./campaigns.ts";
import { documentEdits } from "./properties.ts";
import { overlapPuts } from "./races.ts";
import type { Scenario, Step, ClientAction } from "./types.ts";

export const profiles = [
    "mixed",
    "standard",
    "strict",
    "native",
    "recovery",
    "combined"
] as const;
export type Profile = (typeof profiles)[number];

// Generate the concrete JSON program up front. The replay engine never calls
// this PRNG. Distinct slots let the oracle compose edits made from stale copies.
export function generate(
    seed: number,
    rounds = 4,
    clients?: number,
    joinFiles?: number,
    fileBytes = 1024,
    batches = 1,
    profile: Profile = "mixed"
): Scenario {
    const { mode, native, audit } = resolveProfile(seed, profile);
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

    function sharedHistory(a: string, b: string): Step[] {
        const merged = sharedText();
        const sequences = [a, b].map((last) => {
            const n = revisions.get(last)!;
            const first = merged.replace(slot(last, n), slot(last, n - 1));

            return [first, merged];
        });

        return [
            ["revisions", shared, sequences],
            ["expect", shared, merged]
        ];
    }

    const vault = new VaultProgram();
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
            vault.remember(a + "-" + i + ".bin");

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

    const cli = seed % 4 === 0 ? [...names, "Fresh"] : [choose(names)];
    const watcher = cli[0]!;
    const other = names.find((name) => name !== watcher)!;
    let powerProfile: Scenario["powerProfile"];
    let pending = 0;

    function drainWrites() {
        if (pending) {
            steps.push(["delta", pending]);
            pending = 0;
        }
    }

    function appendScenario(
        kind: number,
        i: number,
        a: string,
        b: string,
        others: string[],
        root: string
    ): number | undefined | "settled" {
        const file = a + "-" + i + ".md",
            body = seed + "/" + i + "/" + a;
        let growth: number | undefined = 1;

        switch (kind) {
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

            case 3: {
                const moved = pick(2) ? file.toLowerCase() : file + ".moved";

                steps.push(
                    ["write", a, file, body],
                    ["notify", a, file],
                    ["settle"],
                    ["move", b, file, moved],
                    ["notify", b, moved, file]
                );
                break;
            }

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
                    ...sharedHistory(a, b)
                );
                break;
            }

            case 7: {
                const tag = "fault-" + i;
                const point = choose([
                    "before fs " +
                        (cli.includes(a) ? "streams.inspect " : "read ") +
                        file,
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
                    ...sharedHistory(a, b)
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

            case 15:
                // Discover successive filesystem changes asynchronously. A scan
                // may see only the last version or publish both in order.
                growth = undefined;
                steps.push(
                    ["watch", a, "automatic"],
                    ["write", a, file, body],
                    ["atomic", a, file, body + "/updated"],
                    ["watch", a, "manual"],
                    [
                        "revisions",
                        file,
                        [[body + "/updated"], [body, body + "/updated"]]
                    ]
                );
                break;

            case 16:
            case 17:
            case 18: {
                const writers = others.length ? [a, b, choose(others)] : [a, b];

                steps.push(...concurrentEdits(pick, writers, root));
                growth = writers.length;
                break;
            }

            case 19: {
                const replaceFiles = pick(2) === 1;

                steps.push(...moveTree(a, b, root, replaceFiles));
                growth = replaceFiles ? 8 : 5;
                break;
            }

            case 20: {
                const tag = "device-" + i;

                steps.push(
                    ["kill", a],
                    ["flush", a],
                    ["start", a],
                    ["idle", a],
                    ["arm", a, tag, "after http PUT documents/* 200", "hold"],
                    ["write", a, file, body],
                    ["notify", a, file],
                    ["hit", tag],
                    ["powerloss", a],
                    ["start", a]
                );
                break;
            }

            case 21: {
                const tag = "backup-" + i;

                // Only the author holds an outstanding receipt on the discarded
                // branch. Other devices have never seen that version.
                steps.push(
                    ...names.map((name): Step => ["kill", name]),
                    ["server", "kill"],
                    ["backup", tag],
                    ["server", "start"],
                    ["start", a],
                    ["idle", a],
                    ["arm", a, tag, "after http PUT documents/* 200", "hold"],
                    ["write", a, file, body],
                    ["notify", a, file],
                    ["hit", tag],
                    ["kill", a],
                    ["server", "kill"],
                    ["restore", tag, "branch"],
                    ["atomic", a, file, body + "/revised"],
                    ["protect", a, file],
                    ["write", b, root + "/offline.md", body + "/offline"],
                    ["server", "start"],
                    [
                        "parallel",
                        names.map((name): ClientAction => ["start", name])
                    ]
                );
                growth = 2;
                break;
            }

            case 22: {
                const source = root + "/one.bin";
                const target = root + "/two.bin";

                steps.push(
                    ["kill", a],
                    ["write", a, source, body],
                    ["write", a, target, body + "/old"],
                    ["start", a],
                    ["settle"],
                    ["kill", b],
                    ["move", b, source, target, "replace"],
                    ["start", b]
                );
                growth = 2;
                break;
            }

            case 23: {
                const tag = "recover-" + i;

                steps.push(
                    ["write", b, file, body],
                    ["notify", b, file],
                    ["settle"],
                    ["protect", a, file],
                    ["arm", a, tag, "native:unlinked:" + file + "->*", "hold"],
                    ["move", b, file, root + "/renamed.md"],
                    ["notify", b, root + "/renamed.md", file],
                    ["hit", tag],
                    ["kill", a],
                    [
                        "arm",
                        a,
                        tag + "-again",
                        "before fs recoverableRename " + file,
                        "hold"
                    ],
                    ["start", a],
                    ["hit", tag + "-again"],
                    ["write", b, root + "/other.md", body + "/other"],
                    ["notify", b, root + "/other.md"],
                    ["kill", a],
                    ["start", a]
                );
                growth = 2;
                break;
            }

            case 24:
                steps.push(...namespaceRace(pick, a, b, root));
                growth = 2;
                break;

            case 25: {
                const writer = choose(cli.filter((name) => name !== "Fresh"));

                steps.push(
                    ...streamingEdit(pick, writer, writer === a ? b : a, root)
                );
                growth = 2;
                break;
            }

            case 26:
                steps.push(...editDuringApply(pick, a, b, root));
                growth = 2;
                break;

            case 27:
                steps.push(...partitionedMove(pick, a, b, root));
                growth = 3;
                break;

            case 35:
                steps.push(...timedEdit(pick, a, b, root, cli.includes(a)));
                growth = 0;
                break;

            case 36:
                steps.push(...cursorReuse(a, b, root));
                return "settled";

            case 39:
                steps.push(...recoveryChain(pick, a, b, root, pick(2) === 1));
                return "settled";

            case 38: {
                const authors = others.length ? [a, b, choose(others)] : [a, b];

                steps.push(...documentEdits(pick, authors, root));
                return "settled";
            }

            case 37:
                steps.push(...interruptedTree(a, b, root));
                return "settled";

            default:
                steps.push(
                    ...vault.next(
                        pick,
                        a,
                        b,
                        i,
                        others.length ? choose(others) : undefined
                    )
                );
                return "settled";
        }

        return growth;
    }

    for (let i = 0; i < rounds * batches; i++) {
        // Revisit one stable identity across the whole campaign. Neither
        // the vault nor the workers are reset at the batch boundary.
        if (batches > 1 && i % rounds === 0) {
            drainWrites();

            const writer = choose(names);
            const path = "log/checkpoint.md";

            steps.push(
                ["atomic", writer, path, "Batch " + (i / rounds + 1)],
                ["notify", writer, path],
                ["delta", 1]
            );
        }

        const a = choose(names),
            b = choose(names.filter((n) => n !== a));
        const others = names.filter((name) => name !== a && name !== b);
        const root = "workspace-" + i;
        const remaining = rounds - (i % rounds);

        if (remaining >= 2 && ((i === 0 && rounds >= 5) || pick(5) === 0)) {
            const span = Math.min(remaining, 2 + pick(5));
            const peer = others.length && pick(2) ? choose(others) : undefined;

            drainWrites();
            steps.push(...pendingRounds(pick, a, b, root, span, peer), [
                "settle"
            ]);
            i += span - 1;
            continue;
        }

        const kind = pick(40);

        // Untargeted creates can overlap earlier recovery work. Drain
        // before arming a wildcard or relying on a shared starting snapshot.
        if (pending >= 5 || ![0, 1].includes(kind)) {
            drainWrites();
        }

        const growth = appendScenario(kind, i, a, b, others, root);

        if (growth === "settled") {
            continue;
        }

        if ([0, 1, 2, 4, 7, 10, 20].includes(kind)) {
            pending++;
        } else {
            steps.push(growth === undefined ? ["settle"] : ["delta", growth]);
        }
    }

    drainWrites();

    if (native || mode === "recovery") {
        steps.push(
            ...recoveryChain(
                pick,
                other,
                watcher,
                "final-" + seed,
                true,
                native
            )
        );
    }

    steps.push(
        ["parallel", names.map((a): ClientAction => ["reload", a])],
        ["start", "Fresh"],
        ["quiet"]
    );

    return {
        version: 1,
        cli,
        idSeed: seed,
        ...(audit && { audit }),
        latency: "wan",
        ...(powerProfile && { powerProfile }),
        steps
    };
}

function resolveProfile(seed: number, profile: Profile) {
    const mode =
        profile === "mixed"
            ? ((["combined", "native", "strict"] as const)[seed % 12] ??
              "standard")
            : profile;
    const native = mode === "native" || mode === "combined";
    const audit =
        mode === "strict" || mode === "combined" || mode === "recovery";

    return { mode, native, audit };
}
