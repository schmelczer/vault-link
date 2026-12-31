import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "note.md", "base"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],

        ["arm", "A", "write", "native:before-replace:note.md", "hold"],
        ["write", "B", "note.md", "server edit"],
        ["notify", "B", "note.md"],
        ["hit", "write"],

        ["write", "A", "note.md", "local edit"],
        // Both replacements touch multiple overlapping character ranges.
        // Preserve the accepted name and put the editor's bytes in a sibling.
        ["expect", "note.md", "server edit"],
        ["retain", "note.md", "local edit"],
        ["revisions", "note.md", [["server edit"]]],
        ["release", "write"],
        ["settle"],

        ["events", 3],
        ["start", "Fresh"],
        ["quiet"]
    ]
} satisfies Scenario;
