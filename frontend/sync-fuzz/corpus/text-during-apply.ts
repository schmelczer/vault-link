import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "note.md", "base"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],

        ["arm", "A", "write", "native:text-read:note.md", "hold"],
        ["write", "B", "note.md", "server edit"],
        ["notify", "B", "note.md"],
        ["hit", "write"],

        ["write", "A", "note.md", "local edit"],
        ["release", "write"],
        ["settle"],

        ["start", "Fresh"],
        ["quiet"]
    ]
} satisfies Scenario;
