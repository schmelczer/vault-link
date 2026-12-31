import type { Attempt, Scenario, Step } from "./types.ts";
import { conflictSource } from "./expectations.ts";
import { VaultProgram } from "./stateful.ts";

// Use the same concrete actions, including the same user choices of winners.
// Only this serial workload requires the order of unrelated commits to agree.
export function differentialProgram(seed: number, rounds: number): Scenario {
    let state = seed;
    const pick = (n: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;

        return Math.floor((state / 2 ** 32) * n);
    };

    const program = new VaultProgram();
    const path = "shared.bin";
    const steps: Step[] = [
        ["write", "A", path, "base"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],
        ["arm", "A", "receipt", "after http PUT documents/* 200", "hold"],
        ["write", "A", path, "x".repeat(65537 + pick(65536))],
        ["notify", "A", path],
        ["hit", "receipt"],
        ["prepared", "receipt"],
        ["kill", "A"],
        ["start", "A"],
        ["delta", 1]
    ];
    program.remember(path);

    for (let i = 0; i < rounds; i++) {
        const first = pick(2) ? "A" : "B";
        steps.push(...program.next(pick, first, first === "A" ? "B" : "A", i));
    }

    steps.push(["reload", "A"], ["reload", "B"], ["start", "Fresh"], ["quiet"]);

    return { version: 1, idSeed: seed, steps };
}

// UUID allocation differs by adapter. The first commit of each identity
// anchors its later edits, renames and deletion.
export function lineage(events: Map<number, Attempt>) {
    const birth = new Map<string, number>();

    return [...events]
        .sort(([x], [y]) => x - y)
        .map(([version, { documentId, request }]) => {
            if (!birth.has(documentId)) {
                birth.set(documentId, version);
            }

            const path = request.path;
            const source = path && conflictSource(path);

            return [
                birth.get(documentId)!,
                request.parentVersionId,
                source,
                source !== path,
                request.hash ?? null
            ] as const;
        });
}
