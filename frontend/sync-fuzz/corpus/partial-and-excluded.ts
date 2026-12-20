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

        ["settings", "A", { ignorePatterns: ["local", "*.tmp"] }],
        ["write", "A", "local/note.md", "private"],
        ["notify", "A", "local/note.md"],
        ["write", "B", "remote.tmp", "public"],
        ["notify", "B", "remote.tmp"],
        ["delta", 1],

        ["disk", "A", { "pending.md": "offline", "local/note.md": "private" }],
        ["disk", "B", { "pending.md": "offline", "remote.tmp": "public" }],

        ["settings", "A", { ignorePatterns: [] }],
        ["delta", 1],
        ["quiet"]
    ]
} satisfies Scenario;
