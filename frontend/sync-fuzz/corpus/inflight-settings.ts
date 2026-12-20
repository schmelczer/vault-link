import type { Scenario } from "../types.ts";

export default {
    version: 1,
    latency: "wan",
    idSeed: 41,
    steps: [
        ["start", "A"],
        ["settle"],

        ["arm", "A", "accepted", "after http PUT documents/* 200", "defer"],
        ["write", "A", "note.md", "accepted before the change"],
        ["notify", "A", "note.md"],
        ["hit", "accepted"],
        ["prepared", "accepted"],

        ["write", "A", "note.md", "newer local edit"],
        ["arm", "A", "abort", "abort http PUT documents/*", "hold"],
        ["begin", "switch", ["settings", "A", { vaultName: "other" }]],
        ["hit", "abort"],
        ["release", "abort"],
        ["release", "accepted"],
        ["end", "switch", "Incompatible vault identity"],
        ["settle"],
        ["events", 2],

        ["arm", "A", "stale", "after http PUT documents/* 200", "defer"],
        ["write", "A", "note.md", "accepted before credential rotation"],
        ["notify", "A", "note.md"],
        ["hit", "stale"],
        ["prepared", "stale"],

        ["arm", "A", "retired", "abort http PUT documents/*", "hold"],
        ["begin", "rotate", ["settings", "A", { credential: "invalid" }]],
        ["hit", "retired"],
        ["release", "retired"],
        ["release", "stale"],
        ["end", "rotate", "Failed to authenticate"],

        ["write", "A", "note.md", "edit made while unauthenticated"],
        ["notify", "A", "note.md"],
        ["begin", "unauthenticated", ["idle", "A"]],
        ["end", "unauthenticated", "Failed to authenticate"],
        ["events", 3],

        ["settings", "A", { credential: "valid" }],
        ["start", "Fresh"],
        ["settle"],
        ["events", 4],
        ["quiet"]
    ]
} satisfies Scenario;
