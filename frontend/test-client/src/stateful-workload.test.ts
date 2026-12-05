import assert from "node:assert/strict";
import { test } from "node:test";
import { generateTrace, serializeTrace, traceTest } from "./workload";
import { compileProgram, type Program } from "./model";
import { minimizeProgram } from "./minimize";

test("seed 1329 at 500 iterations serializes a compact, complete replay", () => {
    const trace = generateTrace(1329, 500);
    const serialized = serializeTrace(trace);
    assert.equal(serialized, JSON.stringify(trace, null, 2));
    assert(
        serialized.length < 10_000_000,
        "Trace should store editor intent once"
    );
    const replay: unknown = JSON.parse(serialized);
    assert.deepEqual(replay, trace);
    const { steps } = traceTest(replay);
    assert(
        steps.filter((step) => step.type === "assert-documents").length >= 500
    );
    assert(steps.some((step) => step.type === "assert-local-files"));
    assert(steps.some((step) => step.type === "assert-server-documents"));
});

test("older version 2 traces discard compiled steps when saved and replay from intent", () => {
    const trace = generateTrace(0, 1);
    const expected = traceTest(trace);
    const oldTrace = { ...trace, steps: expected.steps };
    const serialized = serializeTrace(oldTrace);
    assert.equal(serialized, serializeTrace(trace));
    assert.deepEqual(traceTest(JSON.parse(serialized)), expected);
    assert.equal(
        oldTrace.steps,
        expected.steps,
        "Saving must not mutate the trace"
    );
    assert.deepEqual(traceTest({ ...oldTrace, steps: [] }), expected);
});

test("stateful programs replay primitive batches, crash boundaries, byte domains and conflict histories", () => {
    const seen = new Set<string>();
    let large = false,
        empty = false,
        binary = false,
        unicode = false,
        alias = false,
        immediateRecreate = false;
    for (let seed = 0; seed < 12; seed++) {
        const trace = generateTrace(seed, 25);
        assert.deepEqual(trace, generateTrace(seed, 25));
        assert.deepEqual(
            traceTest(trace),
            traceTest(JSON.parse(JSON.stringify(trace)))
        );
        large ||= trace.program.initial.length >= 70;
        for (const step of traceTest(trace).steps) seen.add(step.type);
        for (const epoch of trace.program.epochs) {
            assert(epoch.actions.length || epoch.history || epoch.scenario);
            for (let i = 0; i < epoch.actions.length; i++) {
                const action = epoch.actions[i];
                if (action.type === "pair")
                    alias ||= action.peerPath !== action.path;
                immediateRecreate ||=
                    action.type === "delete" &&
                    epoch.actions[i + 1]?.type === "create";
                if ("content" in action) {
                    empty ||= action.content === "";
                    binary ||= Array.isArray(action.content);
                    unicode ||=
                        typeof action.content === "string" &&
                        /[^\x00-\x7f]/.test(action.content);
                }
            }
        }
    }
    for (const type of [
        "hold-request",
        "wait-for-request",
        "crash-client",
        "restart-client",
        "crash-server",
        "restart-server",
        "fail-save",
        "wait-for-save-failure",
        "delay-notifications",
        "assert-response",
        "assert-documents"
    ])
        assert(seen.has(type), `Missing ${type}`);
    assert(large && empty && binary && unicode && alias && immediateRecreate);
});

test("shrinking retains the failing editor intent and regenerates a complete independent oracle", async () => {
    const program: Program = {
        clients: 3,
        cacheBytes: 1024,
        initial: [
            { type: "create", key: "a", path: "a.md", content: "A" },
            { type: "create", key: "b", path: "b.md", content: "B" }
        ],
        epochs: [
            {
                writer: 0,
                actions: [{ type: "write", key: "a", content: "irrelevant" }]
            },
            {
                writer: 1,
                actions: [
                    { type: "write", key: "a", content: "also irrelevant" },
                    { type: "write", key: "b", content: "TRIGGER" }
                ]
            },
            {
                writer: 2,
                actions: [{ type: "rename", key: "a", path: "moved.md" }]
            }
        ]
    };
    const failure = "Custom verification failed: Byte mismatch at b.md";
    const reduced = await minimizeProgram(
        program,
        failure,
        async (candidate) => {
            const expected = compileProgram(candidate)
                .filter((s) => s.type === "assert-documents")
                .at(-1)!;
            assert.equal(
                expected.expected.length,
                2,
                "Reducer removed unrelated preservation obligations"
            );
            const fails = candidate.epochs.some((epoch) =>
                epoch.actions.some(
                    (action) =>
                        action.type === "write" && action.content === "TRIGGER"
                )
            );
            return { success: !fails, error: fails ? failure : undefined };
        }
    );
    assert.deepEqual(reduced.program.epochs, [
        {
            writer: 1,
            actions: [{ type: "write", key: "b", content: "TRIGGER" }]
        }
    ]);
    const expected = compileProgram(reduced.program)
        .filter((s) => s.type === "assert-documents")
        .at(-1)!.expected;
    assert.deepEqual(expected, [
        { key: "a", path: "a.md", content: "A" },
        { key: "b", path: "b.md", content: "TRIGGER" }
    ]);
});

test("shrinking rejects dependency-invalid histories and different failure mechanisms", async () => {
    const trace = generateTrace(0, 1);
    const original = trace.program;
    const reduced = await minimizeProgram(
        original,
        "Byte mismatch at a.md",
        async () => ({ success: false, error: "Checkpoint never reached" }),
        4
    );
    assert.deepEqual(reduced.program, original);
    assert.throws(
        () =>
            compileProgram({
                ...original,
                epochs: [
                    {
                        writer: 0,
                        actions: [
                            { type: "write", key: "missing", content: "x" }
                        ]
                    }
                ]
            }),
        /Invalid program/
    );
});
