import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "note.md", "Due Friday"],
        ["start", "A"],
        ["settle"],
        ["write", "B", "note.md", "Due Tuesday"],
        ["start", "B"],
        ["settle"],
        ["disk", "B", { "note.md": "Due Friday Tuesday" }],
        ["events", 2],
        ["start", "Fresh"],
        ["quiet"],
    ],
} satisfies Scenario;
