import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["start", "A"],
        ["settle"],

        ["arm", "A", "accepted", "after http PUT documents/* 200", "hold"],
        ["write", "A", "note.md", "first revision"],
        ["notify", "A", "note.md"],
        ["hit", "accepted"],

        ["write", "A", "note.md", "newer offline revision"],
        ["kill", "A"],
        ["server", "kill"],

        ["server", "start"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],
        ["events", 2],

        ["reload", "A"],
        ["settle"],
        ["events", 2],
        ["settle"]
    ]
} satisfies Scenario;
