import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "note.md", "committed"],
        ["start", "A"],
        ["settle"],

        ["arm", "server", "dirty", "before wal sync", "hold"],
        ["write", "A", "note.md", "pending"],
        ["notify", "A", "note.md"],
        ["hit", "dirty"],

        ["kill", "A"],
        ["powerloss", "server"],
        ["server", "start"],
        ["events", 1],

        ["start", "A"],
        ["start", "Fresh"],
        ["settle"],
        ["events", 2],
        ["quiet"]
    ]
} satisfies Scenario;
