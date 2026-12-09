import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["freeze", "A"],
        ["start", "A"],
        ["settle"],
        [
            "arm",
            "A",
            "conditional",
            "before http GET vault-snapshot",
            { status: 304 },
        ],
        ["notify", "A", "absent"],
        ["hit", "conditional"],
        ["idle", "A"],
        [
            "arm",
            "A",
            "busy",
            "deliver http PUT documents/*",
            { status: 503, body: "busy" },
        ],
        ["write", "A", "note.md", "retry once"],
        ["notify", "A", "note.md"],
        ["hit", "busy"],
        ["begin", "failed", ["idle", "A"]],
        ["end", "failed", "HTTP 503: busy"],
        ["events", 0],
        ["tick", "A", 120],
        ["settle"],
        ["events", 1],
        ["quiet"],
    ],
} satisfies Scenario;
