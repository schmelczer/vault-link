import type { Scenario, Step } from "../types.ts";

export function competingRenames(first: "A" | "B"): Scenario {
    const second = first === "A" ? "B" : "A";
    const winningPath = first + "-shared.md";
    const steps: Step[] = [
        ["write", "A", "shared.md", "same identity"],
        ["write", "A", "alpha.md", "alpha base"],
        ["write", "A", "beta.md", "beta base"],
        ["freeze", "A"],
        ["freeze", "B"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],
    ];
    // Pin both clients to the same server snapshot while the two users work.
    for (const actor of ["A", "B"]) {
        steps.push(
            ["disconnect", actor],
            ["idle", actor],
            ["arm", actor, actor, "after http GET vault-snapshot *", "defer"],
            ["notify", actor, "shared.md"],
            ["hit", actor],
        );
    }
    steps.push(
        ["edit", "B", "alpha.md", "base", "edited by B"],
        ["edit", "A", "beta.md", "base", "edited by A"],
        ["move", "A", "alpha.md", "moved-alpha.md"],
        ["move", "B", "beta.md", "moved-beta.md"],
        ["move", first, "shared.md", winningPath],
        [
            "competing-move",
            second,
            "shared.md",
            second + "-shared.md",
            winningPath,
        ],
        ["release", first],
        ["idle", first],
        ["release", second],
        ["idle", second],
        ["notify", first, winningPath],
        ["settle"],
        ["events", 8],
        ["start", "Fresh"],
        ["quiet"],
        [
            "disk",
            "Fresh",
            {
                [winningPath]: "same identity",
                "moved-alpha.md": "alpha edited by B",
                "moved-beta.md": "beta edited by A",
            },
        ],
        ["quiet"],
    );

    return { version: 1, steps };
}

export default competingRenames("A");
