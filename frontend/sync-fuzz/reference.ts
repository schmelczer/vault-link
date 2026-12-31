import assert from "node:assert/strict";
import { interleavings } from "./races.ts";
import { digest } from "./oracle.ts";
import type { Attempt, ClientAction, Scenario, Step } from "./types.ts";

const actors = ["A", "B", "C"];
const paths = ["one.md", "two.md"];

// A and B each edit one document. C may also move or delete an untouched
// document. This bound keeps all three effects independent of commit order.
export const choices = [
    "xxx",
    "xxy",
    "xyx",
    "xyy",
    "yxx",
    "yxy",
    "yyx",
    "yyy",
    "xxm",
    "xxd",
    "yym",
    "yyd"
];

export const commitOrders = Array.from(
    interleavings(actors.map((actor) => [actor])),
    (order) => order.join("")
);

export function referenceScenario(
    choice: string,
    seed: number,
    cuts = 0,
    order?: string
): Scenario {
    assert(choices.includes(choice));
    const steps: Step[] = [
        ...paths.map((path, i): Step => ["write", "A", path, render(i, 0)]),
        ...actors.map((actor): Step => ["start", actor]),
        ["settle"],
        ...actors.map((actor): Step => ["kill", actor])
    ];

    for (const [index, actor] of actors.entries()) {
        const doc = target(choice, index);
        const path = paths[doc]!;

        if (choice[index] === "m") {
            steps.push(["move", actor, path, "moved.md"]);
        } else if (choice[index] === "d") {
            steps.push(["remove", actor, path]);
        } else {
            // An unpublished save followed by an undo is invisible to peers.
            steps.push(
                ["atomic", actor, path, "draft-" + seed + actor],
                ["atomic", actor, path, render(doc, 0)],
                ["edit", actor, path, actor + "-old", actor + "-new"]
            );
        }
    }

    for (const [doc, path] of paths.entries()) {
        const editors = actors.filter(
            (_, i) => choice[i] === (doc === 0 ? "x" : "y")
        );
        const mask = actors.reduce(
            (m, actor, i) => (editors.includes(actor) ? m | (1 << i) : m),
            0
        );

        if (editors.length === 3) {
            for (const pair of [3, 5, 6]) {
                steps.push([
                    "allow",
                    path,
                    render(doc, pair),
                    actors.filter((_, i) => pair & (1 << i))
                ]);
            }
        }

        if (editors.length > 1) {
            steps.push(["expect", path, render(doc, mask)]);
        }
    }

    if (order) {
        assert(commitOrders.includes(order) && !cuts);

        for (const [index, actor] of [...order].entries()) {
            steps.push(
                ["start", actor],
                ["idle", actor],
                ["events", 3 + index]
            );
        }
    } else if (cuts) {
        steps.push(
            ["arm", "A", "reply", "after http PUT documents/* 200", "hold"],
            ["start", "A"],
            ["hit", "reply"],
            ["prepared", "reply"],
            ["kill", "A"]
        );

        for (let i = 0; i < cuts; i++) {
            const tag = "restart-" + i;
            const boundary =
                i % 2
                    ? "before http GET vault-snapshot"
                    : "after http GET vault-snapshot *";

            steps.push(
                ["arm", "A", tag, boundary, "hold"],
                ["start", "A"],
                ["hit", tag]
            );

            if (i === 0) {
                steps.push([
                    "parallel",
                    [
                        ["start", "B"],
                        ["start", "C"]
                    ]
                ]);
            }

            steps.push(["kill", "A"]);
        }

        steps.push(["start", "A"]);
    } else {
        steps.push(["parallel", actors.map((a): ClientAction => ["start", a])]);
    }

    steps.push(
        ["settle"],
        ["events", 5],
        ["reload", "B"],
        ["start", "Fresh"],
        ["quiet"]
    );

    return {
        version: 1,
        idSeed: seed,
        reference: choice,
        audit: true,
        ...(order && { referenceOrder: order }),
        cli: cuts ? ["A", "C"] : ["B", "Fresh"],
        steps
    };
}

// Pure state machine. Its state is the set of pending writers and two
// logical documents, independent of filenames and the production diff.
// A retry or crash has no visible effect. Each unique commit consumes one
// pending edit. Every prefix must be reachable, including the two births.
export function checkReference(
    choice: string,
    events: ReadonlyMap<number, Attempt>,
    order?: string
) {
    assert(choices.includes(choice));
    const documents = paths.map((path) => ({
        path,
        id: "",
        parent: null as number | null,
        mask: 0
    }));
    const pending = new Set(actors);

    for (const [version, { actor, documentId, request }] of [...events].sort(
        ([a], [b]) => a - b
    )) {
        if (version <= 2) {
            const i = paths.indexOf(request.path ?? "");
            const doc = documents[i];

            assert(
                doc && !doc.id && !documents.some((d) => d.id === documentId),
                "invalid document birth"
            );
            assert.equal(actor, "A");
            assert.equal(request.parentVersionId, null);
            assert.equal(request.hash, digest(Buffer.from(render(i, 0))));
            doc.id = documentId;
            doc.parent = version;
            continue;
        }

        assert(actor && pending.delete(actor), "no pending edit for " + actor);
        if (order) {
            assert.equal(
                actor,
                order[version - 3],
                "divergent commit schedule"
            );
        }

        const index = actors.indexOf(actor);
        const i = target(choice, index);
        const doc = documents[i]!;

        assert.equal(documentId, doc.id, "logical document changed");
        assert.equal(
            request.parentVersionId,
            doc.parent,
            "incorrect causal parent"
        );
        doc.parent = version;

        if (choice[index] === "m" || choice[index] === "d") {
            assert.equal(
                request.path,
                choice[index] === "m" ? "moved.md" : null,
                "wrong namespace operation"
            );
            assert.equal(request.hash, undefined);
        } else {
            doc.mask |= 1 << index;
            assert.equal(request.path, doc.path);
            assert.equal(
                request.hash,
                digest(Buffer.from(render(i, doc.mask))),
                "unreachable merged revision at " + version
            );
        }
    }

    assert.equal(events.size, 5, "unexpected reference history length");
    assert.equal(pending.size, 0, "unpublished reference edits");
}

function target(choice: string, index: number) {
    if (choice[index] === "x" || choice[index] === "y") {
        return choice[index] === "x" ? 0 : 1;
    }

    return choice[0] === "x" ? 1 : 0;
}

function render(doc: number, mask: number) {
    const fields = actors.map(
        (actor, i) => actor + (mask & (1 << i) ? "-new" : "-old")
    );

    return (
        "Document " +
        doc +
        "\n\n" +
        fields.join("\n\nStable paragraph.\n\n") +
        "\n"
    );
}
