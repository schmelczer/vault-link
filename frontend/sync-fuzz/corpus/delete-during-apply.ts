import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "note.md", "base"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],

        ["arm", "A", "unlink", "native:before-unlink:note.md", "hold"],
        ["remove", "B", "note.md"],
        ["notify", "B", "note.md"],
        ["hit", "unlink"],

        ["write", "A", "note.md", "edited before unlink"],
        ["release", "unlink"],
        ["settle"],

        ["start", "Fresh"],
        ["quiet"]
    ]
} satisfies Scenario;
