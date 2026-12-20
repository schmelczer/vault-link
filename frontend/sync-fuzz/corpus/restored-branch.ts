import type { Scenario } from "../types.ts";

export default {
    version: 1,
    // The fork reaches the same head on each branch with a different stateTag.
    // An unmergeable file makes the expected first-contact result unambiguous.
    steps: [
        ["write", "A", "note.bin", "backup"],
        ["start", "A"],
        ["settle"],

        ["kill", "A"],
        ["server", "kill"],
        ["backup", "old"],
        ["server", "start"],
        ["start", "A"],
        ["settle"],

        ["write", "A", "note.bin", "discarded branch"],
        ["notify", "A", "note.bin"],
        ["settle"],

        ["kill", "A"],
        ["server", "kill"],
        ["restore", "old", "branch"],
        ["expect", "note.bin", "backup"],

        ["server", "start"],
        ["write", "C", "new.md", "new branch"],
        ["start", "C"],
        ["settle", ["C"]],

        ["write", "A", "offline.md", "unsent edit"],
        ["start", "A"],
        ["settle"],

        ["start", "Fresh"],
        ["quiet"]
    ]
} satisfies Scenario;
