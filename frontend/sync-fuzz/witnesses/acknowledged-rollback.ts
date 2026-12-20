import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "note.md", "before backup"],
        ["start", "A"],
        ["settle"],

        ["kill", "A"],
        ["server", "kill"],
        ["backup", "old"],
        ["server", "start"],
        ["start", "A"],
        ["settle"],

        ["write", "A", "note.md", "accepted after backup"],
        ["notify", "A", "note.md"],
        ["settle"],

        ["kill", "A"],
        ["server", "kill"],
        ["restore", "old", "branch"],
        ["expect", "note.md", "before backup"],

        ["server", "start"],
        ["start", "A"],
        ["settle"]
    ]
} satisfies Scenario;
