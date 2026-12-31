import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Script } from "node:vm";
import { Coverage, observeFeatures, pickSeed } from "./coverage.ts";
import { adapterCuts } from "./cuts.ts";
import { differentialProgram, lineage } from "./differential.ts";
import { generate } from "./generate.ts";
import { adapterVariant, mutate, mutations } from "./mutations.ts";
import type { Attempt, Scenario } from "./types.ts";
import { validate } from "./validate.ts";

test("each sync defect selects one worker fault or one replay statement", () => {
    const source = readFileSync(
        new URL("../sync-client/dist/replay.cjs", import.meta.url)
    );
    const original = Buffer.from(source);
    const labels = new Set<string>();

    for (const defect of mutations) {
        validate(defect.trace);
        labels.add(defect.label);

        if (defect.layer) {
            const config = readFileSync(
                new URL("../../" + adapterVariant, import.meta.url)
            );
            const variant = mutate(config, defect);

            assert.deepEqual(JSON.parse(variant.toString()), {
                label: defect.label
            });
            assert.throws(() => mutate(variant, defect), /control variant/);
            continue;
        }

        const changed = mutate(source, defect);

        assert(!source.equals(changed), defect.label);
        assert.doesNotThrow(() => new Script(changed.toString()), defect.label);

        assert.throws(
            () => mutate(Buffer.from(defect.original.repeat(2)), defect),
            /one mutation site/
        );
        assert.throws(
            () => mutate(Buffer.alloc(0), defect),
            /one mutation site/
        );
    }

    assert(source.equals(original));
    assert.equal(labels.size, mutations.length);
});

test("all adapter crash traces name a real cut and rejoin with a fresh reader", () => {
    const labels = new Set<string>();

    for (const [label, trace] of adapterCuts()) {
        validate(trace);
        const cut = trace.steps.findIndex(
            ([op, actor]) =>
                op === "hit" &&
                (actor === "cut" || actor === "chunk" || actor === "held")
        );
        const recovery = trace.steps.slice(cut + 1);

        assert(cut >= 0, label);
        assert(
            recovery.some(([op, actor]) => op === "kill" && actor === "A"),
            label
        );
        assert.equal(
            recovery.filter(
                ([op, actor]) => op === "start" && actor === "Fresh"
            ).length,
            1,
            label
        );
        assert.deepEqual(trace.steps.at(-1), ["quiet"]);
        assert(!labels.has(label));
        labels.add(label);
    }

    for (const family of [
        "sqlite",
        "upload",
        "download",
        "restore",
        "sibling",
        "held"
    ]) {
        assert(
            [...labels].some((label) => label.startsWith(family + "-")),
            family
        );
    }
});

test("fixed seeds exercise stateful recovery, time, status and stale cursor checks", () => {
    const features = new Set<string>();

    for (let seed = 0; seed < 128; seed++) {
        const trace = generate(seed, 16, 3, 1);
        validate(trace);

        for (const [op, actor, tag, arg] of trace.steps) {
            if (op === "arm" && arg === "abort http PUT documents/*") {
                features.add(
                    trace.cli?.includes(actor)
                        ? "stream deadline"
                        : "buffer deadline"
                );
            } else if (op === "presence") {
                features.add(Array.isArray(arg) ? "selection" : arg);
            } else if (op === "status") {
                features.add(arg);
            } else if (op === "settle" && actor) {
                features.add("partial");
            } else if (op === "move" && tag.endsWith("/working")) {
                features.add("second tree move");
            } else if (op === "discard-sibling" || op === "competing-move") {
                features.add(op);
            }
        }
    }

    for (const feature of [
        "stream deadline",
        "buffer deadline",
        "selection",
        "stale",
        "absent",
        "pending",
        "UP_TO_DATE",
        "second tree move",
        "partial",
        "discard-sibling",
        "competing-move"
    ]) {
        assert(features.has(feature), feature);
    }
});

test("coverage retains the first successful witness and favors unseen combinations", (t) => {
    const root = mkdtempSync(join(tmpdir(), "vaultlink-coverage-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const make = (seed: number): Scenario => ({
        version: 1,
        cli: seed === 1 ? [] : ["A"],
        steps: [
            ["arm", "A", "commit", "after metadata save", "hold"],
            ["write", "A", "x.md", "first"],
            ["hit", "commit"],
            ["release", "commit"],
            ["settle"]
        ]
    });
    const observed = new Set<string>();
    const coverage = new Coverage();
    const candidates = [1, 2];

    for (const dir of ["first", "again"]) {
        observeFeatures(
            { actor: "A", protected: "x.md", location: "server" },
            observed
        );
        observeFeatures(
            { actor: "A", protected: "x.md", location: "server" },
            observed
        );
        coverage.accept(make(1), join(root, dir, "trace.json"), observed);
    }

    const chosen = pickSeed(candidates, coverage, make);
    coverage.save(root);
    const { programs, behaviors } = JSON.parse(
        readFileSync(join(root, "coverage.json"), "utf8")
    );

    assert.equal(chosen, 2);
    assert.deepEqual(candidates, [1]);
    assert.equal(programs, 2);
    assert.deepEqual(behaviors["preserved/server"], {
        programs: 2,
        example: "first/trace.json"
    });
    assert.equal(behaviors["fault/node/after metadata save"].programs, 2);
    assert.equal(behaviors["fault/cli/after metadata save"], undefined);
});

test("coverage follows a document through parallel starts, directory moves and restarts", (t) => {
    const root = mkdtempSync(join(tmpdir(), "vaultlink-coverage-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const coverage = new Coverage();
    const trace: Scenario = {
        version: 1,
        steps: [
            ["write", "A", "old/x.md", "base"],
            [
                "parallel",
                [
                    ["start", "A"],
                    ["start", "B"]
                ]
            ],
            ["settle"],
            ["move", "B", "old", "new"],
            ["notify", "B", "new", "old"],
            ["settle"],
            ["begin", "restart", ["reload", "A"]],
            ["end", "restart"],
            ["edit", "A", "new/x.md", "base", "edited"],
            ["notify", "A", "new/x.md"],
            ["settle"]
        ]
    };

    validate(trace);
    coverage.accept(trace, join(root, "trace.json"), new Set());
    coverage.save(root);

    const { behaviors } = JSON.parse(
        readFileSync(join(root, "coverage.json"), "utf8")
    );
    assert.equal(behaviors["command/start"].programs, 1);
    assert.equal(behaviors["command/reload"].programs, 1);
    assert.equal(behaviors["age/2/moves/1/restarts/1/edit"].programs, 1);
});

test("adapter comparison ignores allocated names but catches identity and parent drift", () => {
    const make = (documentId: string, id: string) => {
        const path = "x (conflict " + id + ").bin";
        const request = {
            path,
            hash: "first",
            requestId: id,
            deviceId: "A",
            baseStateTag: "0:empty",
            parentVersionId: null
        };

        return new Map<number, Attempt>([
            [1, { documentId, request }],
            [
                2,
                {
                    documentId,
                    request: { ...request, hash: "next", parentVersionId: 1 }
                }
            ]
        ]);
    };
    const a = make("doc", "00000000-0000-0000-0000-000000000001");
    const b = make("different", "00000000-0000-0000-0000-000000000002");

    assert.deepEqual(lineage(a), lineage(b));

    b.get(2)!.documentId = "new";

    assert.notDeepEqual(lineage(a), lineage(b));

    b.get(2)!.documentId = "different";
    b.get(2)!.request.parentVersionId = null;

    assert.notDeepEqual(lineage(a), lineage(b));

    for (const seed of [37, 38, 39]) {
        const trace = differentialProgram(seed, 8);

        validate(trace);
        assert.deepEqual(trace, differentialProgram(seed, 8));
    }
});
