import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["start", "A"],
        ["settle"],

        ["storage", "full"],
        ["arm", "A", "full", "after http PUT documents/* 500", "hold"],
        ["write", "A", "note.md", "written during ENOSPC"],
        ["notify", "A", "note.md"],
        ["hit", "full"],
        ["disk", "A", { "note.md": "written during ENOSPC" }],

        ["kill", "A"],
        ["server", "kill"],
        ["storage", "free"],
        ["server", "start"],

        ["start", "A"],
        ["start", "B"],
        ["settle"],
        ["events", 1],
        ["settle"]
    ]
} satisfies Scenario;
