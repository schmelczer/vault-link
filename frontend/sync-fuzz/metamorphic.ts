import assert from "node:assert/strict";
import type { lineage } from "./differential.ts";
import type { Scenario, Step } from "./types.ts";

export const variants = [
    "control",
    "duplicate",
    "restart",
    "lost-reply",
    "idle",
    "reverse",
    "unrelated",
    "observer",
    "relocate",
    "chunked"
] as const;

type Variant = (typeof variants)[number];
type History = ReturnType<typeof lineage>;

// Keep writers serial here. Each variant changes one thing, so agreement
// includes every committed revision even after an ambiguous acknowledgement.
export function metamorphic(seed: number, variant: Variant): Scenario {
    const prefix = variant === "relocate" ? "mirror/" : "";
    const first = prefix + "project/a.md";
    const second = prefix + "project/b.bin";
    const moved = prefix + "archive/a.md";
    const text = "draft " + seed;
    const binary = {
        base64: Buffer.alloc(65537 + (seed % 8192), seed % 251).toString(
            "base64"
        )
    };
    const steps: Step[] = [
        ["write", "A", first, text],
        ["write", "A", second, "base"],
        ["start", "A"],
        ["start", "B"],
        ["settle"]
    ];

    if (variant === "unrelated") {
        steps.push(
            ["write", "B", "unrelated.txt", "different"],
            ["notify", "B", "unrelated.txt"],
            ["delta", 1]
        );
    }

    if (variant === "observer") {
        steps.push(["start", "Observer"], ["quiet"]);
    }

    const changes: [string, string, string | typeof binary][] = [
        ["B", first, "reviewed " + seed],
        ["A", second, binary]
    ];

    for (const [actor, path, value] of variant === "reverse"
        ? changes.reverse()
        : changes) {
        const lost = variant === "lost-reply" && path === first;

        if (lost) {
            steps.push([
                "arm",
                actor,
                "reply",
                "after http PUT documents/* 200",
                "hold"
            ]);
        }

        steps.push(["atomic", actor, path, value], ["notify", actor, path]);

        if (variant === "duplicate") {
            steps.push(["notify", actor, path], ["notify", actor, path]);
        }

        if (lost) {
            steps.push(
                ["hit", "reply"],
                ["prepared", "reply"],
                ["kill", actor],
                ["start", actor]
            );
        }

        steps.push(["delta", 1]);

        if (variant === "restart") {
            steps.push(["reload", actor], ["quiet"]);
        }

        if (variant === "idle") {
            steps.push(["notify", actor, path], ["idle", actor], ["quiet"]);
        }
    }

    steps.push(
        ["move", "A", first, moved],
        ["notify", "A", moved, first],
        ["delta", 1],
        ["start", "Fresh"],
        ["quiet"]
    );

    return {
        version: 1,
        idSeed: seed,
        cli: ["B", "Fresh"],
        ...(variant === "chunked" && { chunkBytes: 17 + (seed % 113) }),
        steps
    };
}

// A document's first path is unique in this workload. Normalize independent
// event ordering while preserving the entire chain of parents and names.
export function comparable(history: History, variant: Variant) {
    const documents = new Map<
        number,
        { origin: string; last: number; changes: unknown[] }
    >();

    for (const [
        i,
        [birth, parent, path, conflict, hash]
    ] of history.entries()) {
        assert(path, "unexpected deletion in equivalent history");

        if (variant === "unrelated" && path === "unrelated.txt") {
            continue;
        }

        if (variant === "relocate") {
            assert(path.startsWith("mirror/"), "escaped relocated tree");
        }

        const name =
            variant === "relocate" ? path.slice("mirror/".length) : path;
        const doc = documents.get(birth) ?? {
            origin: name,
            last: 0,
            changes: [] as unknown[]
        };

        assert.equal(
            parent,
            doc.last || null,
            "adapter history lost its parent"
        );
        doc.last = i + 1;
        doc.changes.push([name, conflict, hash]);
        documents.set(birth, doc);
    }

    return [...documents.values()]
        .sort((a, b) => a.origin.localeCompare(b.origin))
        .map(({ changes }) => changes);
}
