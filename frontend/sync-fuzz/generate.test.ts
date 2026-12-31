import assert from "node:assert/strict";
import { test } from "node:test";
import { generate } from "./generate.ts";
import { validate } from "./validate.ts";

test("generated histories hold a durable request across edits and recovery on another replica", () => {
    for (let seed = 0; seed < 64; seed++) {
        const trace = generate(seed, 8, 3, 1);
        const { steps } = trace;
        const start = steps.findIndex(([op]) => op === "prepared");
        const end = steps.findIndex(
            ([op], i) =>
                i > start &&
                ["settle", "quiet", "delta", "release", "kill"].includes(op)
        );
        const window = steps.slice(start + 1, end);
        const edits = window.filter((step) => step[0] === "edit");
        const author = edits[0]?.[1];

        assert(start > 0 && end > start);
        assert(edits.length >= 2 && edits.every((step) => step[1] === author));
        assert(
            window.some(([op, actor]) => op === "write" && actor !== author)
        );
        assert.deepEqual(steps.slice(-2), [["start", "Fresh"], ["quiet"]]);
        assert(trace.cli?.length);
        assert.deepEqual(
            trace,
            JSON.parse(JSON.stringify(generate(seed, 8, 3, 1)))
        );
    }
});

test("fixed seeds cover tree mutations, restorations, device failures and three-author conflicts", () => {
    const seen = new Set<string>();

    for (let seed = 0; seed < 128; seed++) {
        const trace = generate(seed, 16, 3, 1);
        const writers = new Map<string, Set<string>>();
        validate(trace);

        for (const step of trace.steps) {
            const [op, actor, path, data] = step;

            switch (op) {
                case "edit":
                case "write": {
                    const authors = writers.get(path) ?? new Set<string>();
                    authors.add(actor);
                    writers.set(path, authors);

                    if (authors.size === 3) {
                        seen.add(
                            path.endsWith(".markdown")
                                ? "three text"
                                : "three binary"
                        );
                    }

                    if (data === "" && path.includes("/")) {
                        seen.add("nested empty file");
                    }
                    break;
                }

                case "powerloss":
                    if (actor !== "server") {
                        seen.add("device");
                    }
                    break;

                case "move":
                    if (step[4] === "replace") {
                        seen.add("replace");
                    }
                    break;

                case "cursor":
                case "allow":
                case "restore":
                case "settings":
                    seen.add(op);
                    break;
            }
        }
    }

    assert.deepEqual(
        seen,
        new Set([
            "nested empty file",
            "replace",
            "device",
            "restore",
            "settings",
            "cursor",
            "three text",
            "three binary",
            "allow"
        ])
    );
});

test("generated recovery chains interrupt the same actor while a peer keeps saving", () => {
    const boundaries = new Set<string>();
    const depths = new Set<number>();

    for (let seed = 0; seed < 256; seed++) {
        const { steps } = generate(seed, 8, 3, 1);
        const counts = new Map<string, number>();

        for (const [i, step] of steps.entries()) {
            if (step[0] !== "arm" || !step[2].includes("-recovery-")) {
                continue;
            }

            const root = step[2].split("-recovery-")[0]!;
            counts.set(root, (counts.get(root) ?? 0) + 1);
            boundaries.add(step[3]);
            const actor = step[1];

            assert.deepEqual(steps[i + 1], ["start", actor]);
            assert.deepEqual(steps[i + 2], ["hit", step[2]]);
            assert.equal(steps[i + 3]?.[0], "atomic");
            assert.notEqual(steps[i + 3]?.[1], actor);
            assert.deepEqual(steps[i + 6], ["kill", actor]);
        }

        for (const count of counts.values()) {
            depths.add(count);
        }
    }

    assert.equal(boundaries.size, 3);
    assert.deepEqual(depths, new Set([2, 3, 4]));
});

test("persistent batches repeatedly edit the same document before a single fresh join", () => {
    const trace = generate(37, 2, 3, 1, 1024, 10);

    validate(trace);
    const checkpoints = trace.steps.filter(
        (step) => step[0] === "atomic" && step[2] === "log/checkpoint.md"
    );

    assert.equal(checkpoints.length, 10);
    assert.equal(new Set(checkpoints.map((step) => step[3])).size, 10);
    assert.equal(
        trace.steps.filter(([op, name]) => op === "start" && name === "Fresh")
            .length,
        1
    );
});

test("CLI selection and history assertions are validated before replay", () => {
    for (const cli of [["server"], ["A", "A"], ["../outside"], true]) {
        assert.throws(() => validate({ version: 1, cli, steps: [["settle"]] }));
    }

    for (const step of [
        ["allow", "x", { base64: "!" }],
        ["revisions", "x", []],
        ["revisions", "x", ["a", "b"]],
        ["revisions", "x", [[{ base64: "!" }]]],
        ["displaced", "x", ""]
    ]) {
        assert.throws(() =>
            validate({ version: 1, steps: [["settle"], step, ["quiet"]] })
        );
    }
});

test("generated saves overlap multiple outstanding requests and resume destructive syscalls", () => {
    const covered = new Set<string>();

    for (let seed = 0; seed < 100; seed++) {
        const trace = generate(Math.imul(seed, 0x9e3779b1) >>> 0, 12, 3, 1);
        const gates = new Map<string, string>();
        const held = new Set<string>();

        for (const step of trace.steps) {
            switch (step[0]) {
                case "prepared":
                    held.add(gates.get(step[1])!);

                    if (held.size === 2) {
                        covered.add("two outstanding");
                    }
                    break;

                case "arm":
                    gates.set(step[2], step[1]);

                    if (step[3].startsWith("native:stream-read:")) {
                        assert(trace.cli?.includes(step[1]));
                        covered.add("stream");
                    }

                    if (step[3].startsWith("native:validated-")) {
                        assert(
                            trace.steps.some(
                                ([op, tag]) =>
                                    op === "release" && tag === step[2]
                            )
                        );
                        covered.add(step[3].split(":")[1]!);
                    }
                    break;

                case "kill":
                    held.delete(step[1]);
                    break;

                case "release":
                    held.delete(gates.get(step[1])!);
                    break;

                case "settle":
                case "delta":
                    assert.equal(held.size, 0);
                    break;

                case "displaced":
                    covered.add("displaced");
                    break;

                case "revisions":
                    if (step[1].endsWith(".markdown")) {
                        const sequences = step[2];

                        if (sequences.length === 2) {
                            assert(
                                sequences.every(
                                    (sequence) =>
                                        sequence.length === 3 &&
                                        String(sequence[1]).includes(
                                            "status: amber green"
                                        )
                                )
                            );
                            covered.add("overlapping replacements");
                            break;
                        }

                        assert.equal(sequences.length, 6);
                        assert.equal(
                            new Set(sequences.map((seq) => seq[0])).size,
                            3
                        );
                        assert.equal(
                            new Set(sequences.map((seq) => seq[1])).size,
                            3
                        );
                        assert.equal(
                            new Set(sequences.map((seq) => seq[2])).size,
                            1
                        );
                        assert(sequences.every((seq) => seq.length === 3));
                        covered.add("merge orders");
                    }
                    break;
            }
        }
    }

    assert.deepEqual(
        covered,
        new Set([
            "two outstanding",
            "overlapping replacements",
            "stream",
            "displaced",
            "validated-unlink",
            "validated-replace",
            "merge orders"
        ])
    );
});
