import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["start", "A"],
        ["settle"],
        ["arm", "A", "uncertain", "after metadata save", { error: "EIO" }],
        ["write", "A", "note.md", "unacknowledged user edit"],
        ["notify", "A", "note.md"],
        ["hit", "uncertain"],
        ["kill", "A"],
        ["start", "A"],
        ["settle"],
        ["start", "B"],
        ["events", 1],
        ["settle"],
    ],
} satisfies Scenario;
