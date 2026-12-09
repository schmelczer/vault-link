import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "from.bin", "moving"],
        ["write", "A", "to.bin", "old destination"],
        ["start", "A"],
        ["settle"],
        ["start", "B"],
        ["settle"],
        ["kill", "A"],
        ["write", "B", "to.bin", "unseen replacement"],
        ["notify", "B", "to.bin"],
        ["settle", ["B"]],
        ["move", "A", "from.bin", "to.bin", "replace"],
        ["start", "A"],
        ["settle"],
        ["start", "Fresh"],
        ["quiet"],
    ],
} satisfies Scenario;
