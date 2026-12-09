import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "old.md", "unchanged content"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],
        ["arm", "A", "copied", "native:copied:old.md->*", "hold"],
        ["move", "B", "old.md", "new.md"],
        ["notify", "B", "new.md", "old.md"],
        ["hit", "copied"],
        [
            "disk",
            "A",
            { "old.md": "unchanged content", "new.md": "unchanged content" },
        ],
        ["kill", "A"],
        ["start", "A"],
        ["settle"],
    ],
} satisfies Scenario;
