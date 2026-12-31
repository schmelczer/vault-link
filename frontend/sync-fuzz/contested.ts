import assert from "node:assert/strict";
import { conflictSource } from "./expectations.ts";
import { digest } from "./oracle.ts";
import type { Scenario, Step, Attempt } from "./types.ts";

export const disputes = [
    "delete-edit",
    "rename-edit",
    "rename-delete",
    "rename-rename",
    "binary",
    "delete-delete"
] as const;
export type Dispute = (typeof disputes)[number];

const original = "item.bin";
const moved = "archive/item.bin";
const rival = "other/item.bin";

interface Commit {
    actor: string;
    path: string | null;
    body?: string;
    birth?: boolean;
    sibling?: boolean;
}

// Both writers work from the same durable ancestor. Interrupt the winner
// after commit to let the peer act before receipt recovery.
export function contested(
    kind: Dispute,
    first: "A" | "B",
    seed: number,
    crash: boolean
): Scenario {
    const second = first === "A" ? "B" : "A";
    const steps: Step[] = [
        ["write", "A", original, "base"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],
        ["kill", "A"],
        ["kill", "B"]
    ];

    if (kind === "rename-rename") {
        const win = first === "A" ? moved : rival;
        steps.push(
            ["move", first, original, win],
            [
                "competing-move",
                second,
                original,
                first === "A" ? rival : moved,
                win
            ]
        );
    } else if (kind === "rename-edit") {
        steps.push(
            ["atomic", "B", original, "B"],
            ["move", "A", original, moved]
        );
    } else {
        if (kind === "rename-delete") {
            steps.push(["move", "A", original, moved]);
        } else if (kind === "binary") {
            steps.push(["atomic", "A", original, "A"]);
        } else {
            steps.push(["remove", "A", original]);
        }

        if (kind.endsWith("delete")) {
            steps.push(["remove", "B", original]);
        } else {
            steps.push(["atomic", "B", original, "B"]);
        }
    }

    if (crash) {
        steps.push(
            [
                "arm",
                first,
                "accepted",
                "after http PUT documents/* 200",
                "hold"
            ],
            ["start", first],
            ["hit", "accepted"],
            ["prepared", "accepted"],
            ["kill", first],
            ["start", second],
            ["idle", second],
            ["start", first]
        );
    } else {
        steps.push(
            ["start", first],
            ["idle", first],
            ["events", 2],
            ["start", second]
        );
    }

    steps.push(["settle"], ["reload", first], ["start", "Fresh"], ["quiet"]);

    return {
        version: 1,
        idSeed: seed,
        cli: [second],
        audit: true,
        dispute: kind,
        first,
        steps
    };
}

// Each prefix must leave at least one legal execution. In particular, a
// concurrent edit after deletion needs a new identity. An edit committed
// first invalidates a stale deletion. A rename preserves content ancestry.
export function checkDispute(
    kind: Dispute,
    events: ReadonlyMap<number, Attempt>,
    first?: "A" | "B"
) {
    let possible = (["A", "B"] as const)
        .filter((a) => !first || first === a)
        .map((a) => history(kind, a));
    const root = events.get(1)?.documentId;

    for (let i = 0; i < events.size; i++) {
        const event = events.get(i + 1);
        assert(event, "missing contested commit");
        const { actor, documentId, request } = event;

        possible = possible.filter((plan) => {
            const step = plan[i];
            if (!step || step.actor !== actor) {
                return false;
            }

            const path = request.path;
            const samePath = step.sibling
                ? path && path !== original && conflictSource(path) === original
                : path === step.path;
            const hash =
                step.body === undefined
                    ? undefined
                    : digest(Buffer.from(step.body));

            return (
                samePath &&
                request.hash === hash &&
                request.parentVersionId ===
                    (step.birth || i === 0 ? null : i) &&
                (step.birth ? documentId !== root : documentId === root)
            );
        });

        assert(
            possible.length,
            "unreachable " + kind + " prefix at version " + (i + 1)
        );
    }

    assert(
        possible.some((plan) => plan.length === events.size),
        "unfinished " + kind + " history"
    );
}

function history(kind: Dispute, first: "A" | "B"): Commit[] {
    const base: Commit = { actor: "A", path: original, body: "base" };
    const rename: Commit = { actor: "A", path: moved };
    const edit: Commit = { actor: "B", path: original, body: "B" };
    const remove: Commit = { actor: first, path: null };

    switch (kind) {
        case "rename-edit":
            return first === "A"
                ? [base, rename, { ...edit, path: moved }]
                : [base, edit, rename];
        case "rename-rename":
            return [
                base,
                { actor: first, path: first === "A" ? moved : rival }
            ];
        case "rename-delete":
            return first === "A"
                ? [base, rename]
                : [base, remove, { ...rename, body: "base", birth: true }];
        case "delete-edit":
            return first === "A"
                ? [base, remove, { ...edit, birth: true }]
                : [base, edit];
        case "delete-delete":
            return [base, remove];
        case "binary": {
            const second = first === "A" ? "B" : "A";

            return [
                base,
                { actor: first, path: original, body: first },
                {
                    actor: second,
                    path: original,
                    body: second,
                    birth: true,
                    sibling: true
                }
            ];
        }
    }
}
