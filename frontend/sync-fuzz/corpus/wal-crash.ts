import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["start", "A"],
        ["settle"],

        ["arm", "server", "wal", "before wal sync", "hold"],
        ["write", "A", "note.md", "written while the server crashes"],
        ["notify", "A", "note.md"],
        ["hit", "wal"],

        ["server", "kill"],
        ["kill", "A"],

        ["server", "start"],
        ["start", "A"],
        ["settle"],

        ["events", 1],
        ["start", "B"],
        ["quiet"]
    ]
} satisfies Scenario;
