import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["freeze", "A"],
        ["write", "A", "note.md", "first version"],
        ["start", "A"],
        ["settle"],
        ["start", "B"],
        ["settle"],
        [
            "arm",
            "B",
            "old-position",
            "before ws receive cursorPositions",
            "defer",
        ],
        ["cursor", "A", { "note.md": [{ start: 1, end: 3 }] }],
        ["hit", "old-position"],
        ["write", "B", "note.md", "second version"],
        ["notify", "B", "note.md"],
        ["delta", 1],
        ["release", "old-position"],
        [
            "arm",
            "A",
            "heartbeat",
            "before ws send cursorPositions",
            "duplicate",
        ],
        ["tick", "A", 15000],
        ["hit", "heartbeat"],
        ["cursor", "A", {}],
        ["disconnect", "A"],
        ["start", "Fresh"],
        ["quiet"],
    ],
} satisfies Scenario;
