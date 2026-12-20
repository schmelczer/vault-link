import type { Scenario } from "../types.ts";

function restartTwice(first: string, recovery: string): Scenario {
    return {
        version: 1,
        steps: [
            ["write", "A", "old.md", "durable contents"],
            ["start", "A"],
            ["start", "B"],
            ["settle"],

            ["arm", "A", "published", first, "hold"],
            ["move", "B", "old.md", "new.md"],
            ["notify", "B", "new.md", "old.md"],
            ["hit", "published"],
            ["kill", "A"],

            // Restart with the persisted ticket and interrupt its recovery.
            ["arm", "A", "recovering", recovery, "hold"],
            ["start", "A"],
            ["hit", "recovering"],
            ["kill", "A"],

            ["start", "A"],
            ["start", "Fresh"],
            ["settle"],
            ["events", 2],
            ["quiet"]
        ]
    };
}

export function* recoveryCuts() {
    for (const phase of ["move-staged", "copied", "unlinked"]) {
        const first = "native:" + phase + ":old.md->new.md";

        for (const boundary of ["before", "after"]) {
            yield restartTwice(
                first,
                boundary + " fs recoverableRename old.md"
            );
        }
    }
}

// Restart with the old name detached, then interrupt publication during recovery.
export default restartTwice(
    "native:unlinked:old.md->new.md",
    "native:copied:old.md->new.md"
);
