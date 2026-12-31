import type { Scenario, Step } from "./types.ts";

// Lose a successful reply, then interrupt successive attempts to recover
// it. A peer can supersede the very same request during each outage.
export function recoveryChain(
    pick: (n: number) => number,
    author: string,
    peer: string,
    root: string,
    sameDocument = false,
    native = false
): Step[] {
    const path = root + "/pending.md";
    const reply = root + "-lost";
    const count = 2 + pick(3);
    const gates = [
        "after metadata load",
        "before http GET vault-snapshot",
        "after http GET vault-snapshot *"
    ];
    const steps: Step[] = [
        ["arm", author, reply, "after http PUT documents/* 200", "hold"],
        ["atomic", author, path, "pending " + root],
        ["notify", author, path],
        ["hit", reply],
        ["prepared", reply],
        ["kill", author]
    ];

    if (sameDocument) {
        steps.push(
            ["settle", [peer]],
            [
                "revisions",
                path,
                [
                    Array.from(
                        { length: count },
                        (_, i) => "while recovering " + i
                    )
                ]
            ]
        );
    }

    if (native) {
        steps.push(["watch", peer, "native"], ["idle", peer]);
    }

    for (let i = 0; i < count; i++) {
        const gate = root + "-recovery-" + i;
        const file = sameDocument ? path : root + "/peer-" + i + ".md";

        steps.push(
            ["arm", author, gate, gates[pick(gates.length)]!, "hold"],
            ["start", author],
            ["hit", gate],
            ["atomic", peer, file, "while recovering " + i],
            native ? ["watched", peer, file] : ["notify", peer, file],
            ["idle", peer],
            ["kill", author]
        );
    }

    if (native) {
        steps.push(["watch", peer, "manual"]);
    }

    steps.push(["start", author], ["delta", sameDocument ? count : 1 + count]);

    return steps;
}

// Exercise discovery without notifying the sync client from the driver.
export function watchedVault(seed: number, rounds: number): Scenario {
    const steps: Step[] = [
        ["start", "A"],
        ["start", "B"],
        ["settle"],
        ["watch", "A", "native"],
        ["idle", "A"]
    ];

    for (let i = 0; i < rounds; i++) {
        const file = "note-" + i + ".md";
        const to = "moved-" + i + ".md";

        const gate = "rename-" + i;
        const restart = (seed + i) % 3 === 0;

        steps.push(
            ["atomic", "A", file, "initial " + seed + i],
            ["watched", "A", file],
            ["delta", 1]
        );

        if (restart) {
            steps.push([
                "arm",
                "A",
                gate,
                "before http PUT documents/*",
                "defer"
            ]);
        }

        steps.push(["move", "A", file, to], ["watched", "A", to]);

        if (restart) {
            steps.push(
                ["hit", gate],
                ["prepared", gate],
                ["kill", "A"],
                ["start", "A"]
            );
        }

        steps.push(
            ["delta", 1],
            ["atomic", "A", to, "revised " + seed + i],
            ["watched", "A", to],
            ["delta", 1],
            ["remove", "A", to],
            ["watched", "A", to],
            ["delta", 1]
        );
    }

    steps.push(["reload", "A"], ["start", "Fresh"], ["quiet"]);

    return { version: 1, idSeed: seed, cli: ["A"], steps };
}

// Keep an upload outstanding across an incompatible version probe.
// Crash while recovering its receipt, then let a peer publish a newer save.
export function interruptedUpgrade(seed: number, cli: boolean): Scenario {
    const path = "pending.md";
    const value = "saved-" + seed;
    const steps: Step[] = [
        ["write", "A", path, "initial"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],
        ["arm", "A", "commit", "after http PUT documents/* 200", "defer"],
        ["atomic", "A", path, value],
        ["notify", "A", path],
        ["hit", "commit"],
        ["prepared", "commit"],
        ["compat", "A"],
        ["prepared", "commit"],
        ["kill", "A"],
        ["settle", ["B"]],
        ["arm", "A", "restart", "after http GET vault-snapshot *", "hold"],
        ["start", "A"],
        ["hit", "restart"],
        ["atomic", "B", path, "peer-" + seed],
        ["notify", "B", path],
        ["idle", "B"],
        ["kill", "A"],
        ["start", "A"],
        ["settle"],
        ["events", 3],
        ["start", "Fresh"],
        ["quiet"]
    ];

    return { version: 1, idSeed: seed, cli: [cli ? "A" : "B"], steps };
}

// Reuse the same names across unrelated generations. Inspect every
// quiescent prefix rather than waiting for the last reader to join.
export function endurance(seed: number, rounds: number): Scenario {
    const path = "working.md";
    const moved = "archive/working.md";
    const steps: Step[] = [["start", "A"], ["start", "B"], ["settle"]];

    for (let i = 0; i < rounds; i++) {
        const [writer, reader] =
            (i + seed) % 2 ? (["A", "B"] as const) : (["B", "A"] as const);
        const body = "generation " + i + " from " + writer;

        steps.push(
            ["atomic", writer, path, body],
            ["notify", writer, path],
            ["delta", 1],
            ["move", reader, path, moved],
            ["notify", reader, moved, path],
            ["delta", 1]
        );

        if (i % 3 === 0) {
            steps.push(["reload", writer], ["quiet"]);
        }

        steps.push(
            ["atomic", writer, moved, body + " edited"],
            ["notify", writer, moved],
            ["delta", 1],
            ["status", reader, moved, "UP_TO_DATE"],
            ["remove", reader, moved],
            ["notify", reader, moved],
            ["delta", 1],
            ["monitor"]
        );
    }

    steps.push(
        ["reload", "A"],
        ["reload", "B"],
        ["start", "Fresh"],
        ["quiet"],
        ["monitor"],
        ["quiet"]
    );

    return { version: 1, idSeed: seed, cli: ["B"], steps };
}
