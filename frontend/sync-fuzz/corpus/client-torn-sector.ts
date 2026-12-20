import type { Scenario } from "../types.ts";

const original = "a".repeat(1024);
const edited = "b".repeat(1024);

export default {
    version: 1,
    powerProfile: "sector-prefix",
    steps: [
        ["write", "A", "note.md", original],
        ["write", "A", "replace.md", original],
        ["start", "A"],
        ["settle"],

        ["kill", "A"],
        ["flush", "A"],
        ["start", "A"],
        ["settle"],

        ["pause", "A"],
        ["write", "A", "note.md", edited],
        ["atomic", "A", "replace.md", edited],
        ["powerloss", "A"],

        [
            "disk",
            "A",
            {
                "note.md": edited.slice(0, 512) + original.slice(512),
                "replace.md": original
            }
        ],

        // The user resaves the complete edit after observing the tear.
        ["write", "A", "note.md", edited],
        ["atomic", "A", "replace.md", edited],
        ["start", "A"],
        ["settle"],
        ["events", 4],
        ["quiet"]
    ]
} satisfies Scenario;
