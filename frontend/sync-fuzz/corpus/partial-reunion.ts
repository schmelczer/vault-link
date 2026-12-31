import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["start", "A"],
        ["start", "B"],
        ["settle"],

        ["kill", "B"],
        ["write", "B", "pending.md", "offline"],
        ["settle", ["A"]],
        ["events", 0],

        ["start", "B"],
        ["delta", 1],

        ["write", "A", ".local/note.md", "draft"],
        ["notify", "A", ".local/note.md"],
        ["write", "B", "remote.tmp", "public"],
        ["notify", "B", "remote.tmp"],
        ["delta", 2],
        ["quiet"]
    ]
} satisfies Scenario;
