import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["freeze", "A"],
        ["start", "A"],
        ["settle"],
        [
            "settings",
            "A",
            { requestTimeoutMs: 200, networkRetryIntervalMs: 100 },
        ],
        ["settle"],
        ["arm", "A", "late", "after http PUT documents/* 200", "defer"],
        ["write", "A", "note.md", "once"],
        ["notify", "A", "note.md"],
        ["hit", "late"],
        ["tick", "A", 200],
        ["release", "late"],
        ["begin", "attempt", ["idle", "A"]],
        ["end", "attempt", "TimeoutError"],
        ["tick", "A", 100],
        ["settle"],
        ["events", 1],
        ["quiet"],
    ],
} satisfies Scenario;
