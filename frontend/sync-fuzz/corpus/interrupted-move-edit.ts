import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "old.md", "base"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],

        ["arm", "A", "copy", "native:copied:old.md->new.md", "hold"],
        ["move", "B", "old.md", "new.md"],
        ["notify", "B", "new.md", "old.md"],
        ["hit", "copy"],

        ["write", "A", "old.md", "typed after the copy"],
        ["kill", "A"],

        ["start", "A"],
        ["settle"],
        ["events", 3],
        ["start", "Fresh"],
        ["quiet"]
    ]
} satisfies Scenario;
