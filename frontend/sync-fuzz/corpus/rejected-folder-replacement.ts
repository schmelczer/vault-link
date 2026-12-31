import type { Scenario } from "../types.ts";

// Reject the first upload, then kill the CLI after the server accepts the
// retry. A peer observes the intermediate snapshot before the CLI recovers.
export default {
    version: 1,
    cli: ["A"],
    steps: [
        ["write", "A", "old.md", "original"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],

        ["remove", "A", "old.md"],
        ["write", "A", "old.md/child.txt", "replacement"],
        [
            "arm",
            "A",
            "refusal",
            "deliver http PUT documents/*",
            { status: 413, body: "too large" }
        ],
        ["notify", "A", "old.md", "old.md/child.txt"],
        ["hit", "refusal"],
        ["begin", "failed", ["idle", "A"]],
        ["end", "failed", "HTTP 413"],
        ["events", 1],
        ["disk", "B", { "old.md": "original" }],

        ["arm", "A", "accepted", "after http PUT documents/* 200", "hold"],
        ["notify", "A", "old.md/child.txt"],
        ["hit", "accepted"],
        ["kill", "A"],
        ["notify", "B", "old.md"],
        ["idle", "B"],
        ["events", 2],

        ["start", "A"],
        ["settle"],
        ["events", 4],
        ["disk", "A", { "old.md/child.txt": "replacement" }],
        ["disk", "B", { "old.md/child.txt": "replacement" }],

        ["remove", "A", "old.md/child.txt"],
        ["rmdir", "A", "old.md"],
        ["write", "A", "old.md", "new file"],
        ["notify", "A", "old.md", "old.md/child.txt"],
        ["delta", 3],
        ["disk", "B", { "old.md": "new file" }],

        ["start", "Fresh"],
        ["quiet"]
    ]
} satisfies Scenario;
