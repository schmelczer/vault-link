import assert from "node:assert/strict";
import { test } from "node:test";
import { Random } from "../../test-support/random";
import { generateAdversarialScenario } from "./adversarial-workload";
import { compileProgram, type Program } from "./model";
import { conflictPath } from "./histories";
import { generateTrace, traceTest } from "./workload";
import { minimizeProgram } from "./minimize";

test("new seeded scenarios exercise all requested gap families and keep complete oracles", () => {
    const seen = new Set<string>();
    const points = new Set<string>();
    for (let seed = 0; seed < 40; seed++) {
        const trace = generateTrace(seed, 32);
        assert.equal(trace.program.runtime, "worker");
        assert.equal(trace.program.filesystem, seed % 2 ? "node" : "memory");
        assert.notDeepEqual(
            trace.program.bootstrap!.locals[0].documents[0].content,
            trace.program.initial[0].content
        );
        for (const epoch of trace.program.epochs) {
            if (epoch.scenario) {
                seen.add(epoch.scenario.type);
                if (epoch.scenario.type === "application")
                    points.add(epoch.scenario.point);
                if (epoch.scenario.type === "native-crash")
                    points.add(epoch.scenario.point);
            }
        }
        const steps = traceTest(trace).steps;
        assert(
            steps.some(
                (step) =>
                    step.type === "drop-response" && (step.count ?? 0) >= 2
            )
        );
        assert(steps.some((step) => step.type === "crash-recovery"));
        assert(
            steps.some(
                (step) =>
                    step.type === "set-settings" &&
                    step.settings.maxFileSizeMB !== undefined
            )
        );
    }
    assert.deepEqual([...seen].sort(), [
        "application",
        "classification",
        "limits",
        "namespace",
        "native-crash",
        "pipeline"
    ]);
    for (const point of [
        "read:snapshot:$old",
        "before:mkdir:$new",
        "before:write:$old",
        "durable:write:$old",
        "before:rename:$old->$new",
        "before:unlink:$old",
        "native:truncated",
        "native:partial-write",
        "native:unlinked"
    ])
        assert(points.has(point), `Missing ${point}`);
});

test("unresolved pipelines span both writers and multiple revisions before their first convergence check", () => {
    let serial = 0;
    const scenario = generateAdversarialScenario(
        new Random(19),
        25,
        0,
        1,
        "pipeline",
        () => `p${serial++}`,
        "memory"
    );
    assert.equal(scenario.type, "pipeline");
    if (scenario.type !== "pipeline") return;
    scenario.saveFailures = "durable";
    scenario.point = "after";
    const program: Program = {
        clients: 3,
        cacheBytes: 1024,
        initial: [],
        runtime: "worker",
        epochs: [{ writer: 0, actions: [], scenario }]
    };
    const steps = compileProgram(program);
    const held = steps.findIndex((step) => step.type === "wait-for-request");
    const reset = steps.findIndex(
        (step, index) => index > held && step.type === "reset-client"
    );
    const interleaving = steps.slice(held + 1, reset);
    assert(!interleaving.some((step) => step.type === "barrier"));
    assert(
        interleaving.filter(
            (step) => step.type === "update" || step.type === "create-bytes"
        ).length >= 4
    );
    assert(
        interleaving.filter((step) => step.type === "fail-save").length >= 2
    );
    assert(interleaving.filter((step) => step.type === "rename").length >= 2);
    assert(interleaving.some((step) => step.type === "drain-notifications"));
    const final = steps
        .filter((step) => step.type === "assert-documents")
        .at(-1)!;
    assert.equal(final.expected.length, 2);
    assert.deepEqual(
        final.expected.find((doc) => doc.key === scenario.initial[0].key)!
            .content,
        scenario.revisions.at(-1)
    );
});

test("pipeline reduction shrinks revisions and repeated faults while retaining complete final bytes", async () => {
    let serial = 0;
    const scenario = generateAdversarialScenario(
        new Random(25),
        24,
        0,
        1,
        "reduce",
        () => `r${serial++}`,
        "memory"
    );
    assert(scenario.type === "pipeline");
    scenario.revisions = ["a", "b", "c", "d", "writer-final"];
    scenario.peerRevisions = ["e", "f", "g", "h", "peer-final"];
    scenario.drops = 5;
    const program: Program = {
        clients: 3,
        cacheBytes: 1024,
        initial: [],
        runtime: "worker",
        epochs: [{ writer: 0, actions: [], scenario }]
    };
    const reduced = await minimizeProgram(
        program,
        "pipeline failure",
        async (candidate) => {
            const final = compileProgram(candidate)
                .filter((step) => step.type === "assert-documents")
                .at(-1)!;
            return final.expected.some(
                (doc) => doc.content === "writer-final"
            ) && final.expected.some((doc) => doc.content === "peer-final")
                ? { success: false, error: "pipeline failure" }
                : { success: true };
        },
        100
    );
    const result = reduced.program.epochs[0].scenario;
    assert(result?.type === "pipeline");
    assert.equal(result.revisions.length, 3);
    assert.equal(result.peerRevisions.length, 3);
    assert.equal(result.drops, 1);
    assert.equal(result.revisions.at(-1), "writer-final");
    assert.equal(result.peerRevisions.at(-1), "peer-final");
});

test("native crash reduction can remove recovery interruptions and injected load failures", async () => {
    let serial = 0;
    const scenario = generateAdversarialScenario(
        new Random(30),
        30,
        0,
        1,
        "reduce",
        () => `r${serial++}`,
        "node"
    );
    assert(scenario.type === "native-crash");
    scenario.point = "native:partial-write";
    const program: Program = {
        clients: 3,
        cacheBytes: 0,
        initial: [],
        filesystem: "node",
        runtime: "worker",
        epochs: [{ writer: 0, actions: [], scenario }]
    };
    const reduced = await minimizeProgram(
        program,
        "native failure",
        async (candidate) =>
            candidate.epochs.some(
                (epoch) => epoch.scenario?.type === "native-crash"
            )
                ? { success: false, error: "native failure" }
                : { success: true }
    );
    const result = reduced.program.epochs[0].scenario;
    assert(result?.type === "native-crash");
    assert.equal(result.recoveryCrashes, 0);
    assert.equal(result.loadFailures, 0);
    assert.equal(
        compileProgram(reduced.program)
            .filter((step) => step.type === "assert-documents")
            .at(-1)!.expected.length,
        2
    );
});

test("invalid scenario runtimes and mixed schedules are rejected before replay", () => {
    let serial = 0;
    const scenario = generateAdversarialScenario(
        new Random(25),
        25,
        0,
        1,
        "invalid",
        () => `r${serial++}`,
        "memory"
    );
    assert(scenario.type === "pipeline");
    const program: Program = {
        clients: 3,
        cacheBytes: 0,
        initial: [],
        epochs: [{ writer: 0, actions: [], scenario }]
    };
    assert.throws(() => compileProgram(program), /needs a live worker/);
    program.runtime = "worker";
    program.epochs[0].drop = { kind: "content", point: "after" };
    assert.throws(() => compileProgram(program), /owns its mutation schedule/);
    delete program.epochs[0].drop;
    scenario.drops = 0;
    assert.throws(
        () => compileProgram(program),
        /Invalid scenario fault count/
    );
    const native = generateAdversarialScenario(
        new Random(30),
        30,
        0,
        1,
        "invalid",
        () => `r${serial++}`,
        "node"
    );
    program.epochs[0].scenario = native;
    assert.throws(() => compileProgram(program), /needs a native filesystem/);
});

test("independent path oracle handles reserved names, sanitization, UTF-8 budgets and several suffix blockers", () => {
    assert.equal(conflictPath("CON/aux .md", "id", []), "_CON/_aux .md");
    assert.equal(conflictPath("bad?/trail. ", "id", []), "bad_/trail_");
    const long = conflictPath(
        `${"🦊".repeat(150)}.${"界".repeat(100)}`,
        "id",
        []
    );
    assert(Buffer.byteLength(long.replace("{{id}}", "0".repeat(36))) <= 255);
    const occupied = ["same.bin"];
    for (let index = 0; index < 4; index++)
        occupied.push(conflictPath("same.bin", "id", occupied));
    assert.equal(
        conflictPath("same.bin", "id", occupied),
        "same (conflict {{id}}) (4).bin"
    );
    assert.equal(
        conflictPath("deep/BRANCH/child.bin", "id", [
            "deep/branch/blocker.bin"
        ]),
        "deep/BRANCH (conflict {{id}})/child.bin"
    );
});
