import type { Scenario, Step } from "../types.ts";

// Cross a trash page boundary, then reuse a deleted path. The new live
// document must account for its own history independently of its namesake.
const notes = Array.from({ length: 9 }, (_, i) => "folder/" + i + ".md");
const reused = notes[0]!;

export default {
    version: 1,
    cli: ["A"],
    steps: [
        ...notes.map((path): Step => ["write", "A", path, "original " + path]),
        ["start", "A"],
        ["start", "B"],
        ["settle"],
        ["events", notes.length],

        ["kill", "A"],
        ...notes.map((path): Step => ["remove", "A", path]),
        ["start", "A"],
        ["delta", notes.length],

        ["write", "B", reused, "new note"],
        ["notify", "B", reused],
        ["revisions", reused, [["new note"]]],
        ["delta", 1],

        ["start", "Fresh"],
        ["quiet"]
    ]
} satisfies Scenario;
