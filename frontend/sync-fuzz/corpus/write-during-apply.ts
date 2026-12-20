import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "note.bin", "base"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],

        ["arm", "A", "write", "before fs writeIfUnchanged note.bin", "defer"],
        ["write", "B", "note.bin", "server edit"],
        ["notify", "B", "note.bin"],
        ["hit", "write"],

        ["write", "A", "note.bin", "local edit"],
        ["release", "write"],
        ["settle"],

        ["start", "Fresh"],
        ["quiet"]
    ]
} satisfies Scenario;
