import assert from "node:assert/strict";
import { test } from "node:test";
import { ReferenceModel, compileProgram, type Program } from "./model";
import { mergeReplica } from "./histories";
import { generateTrace, traceTest, serializeTrace } from "./workload";
import { minimizeProgram } from "./minimize";
import { NetworkFaults } from "../../test-support/network";

const initial = () => {
    const model = new ReferenceModel();
    model.apply({
        type: "create",
        key: "a",
        path: "a.bin",
        content: [0, 255, 1]
    });
    model.apply({
        type: "create",
        key: "b",
        path: "b.bin",
        content: [0, 255, 2]
    });
    return model;
};

test("independent replica policy covers delete/update, delete/rename, conflicting renames and target replacement", () => {
    const base = initial();
    let local = base.fork(),
        remote = base.fork();
    local.apply({ type: "delete", key: "a" });
    remote.apply({ type: "write", key: "a", content: [0, 255, 9] });
    assert.deepEqual(mergeReplica(base, local, remote), [base.get("b")]);

    remote.apply({ type: "rename", key: "a", path: "remote.bin" });
    assert.deepEqual(
        mergeReplica(base, local, remote).find((doc) => doc.key === "a"),
        { key: "a", path: "remote.bin", content: [0, 255, 9] }
    );
    local = base.fork();
    remote = base.fork();
    local.apply({ type: "rename", key: "a", path: "local.bin" });
    remote.apply({ type: "rename", key: "a", path: "remote.bin" });
    assert.equal(
        mergeReplica(base, local, remote).find((doc) => doc.key === "a")!.path,
        "remote.bin"
    );

    local = base.fork();
    remote = base.fork();
    local.apply({ type: "rename", key: "a", path: "b.bin", replace: true });
    assert(!local.documents.has("b"));
    assert.deepEqual(mergeReplica(base, local, remote), [
        { key: "a", path: "b.bin", content: [0, 255, 1] }
    ]);
    remote.apply({ type: "rename", key: "b", path: "b-moved.bin" });
    assert.equal(mergeReplica(base, local, remote).length, 2);
});

test("namespace collisions keep canonical bytes and allocate symbolic identities without collapsing files", () => {
    const base = initial(),
        local = base.fork(),
        remote = base.fork();
    local.apply({ type: "rename", key: "a", path: "target.bin" });
    remote.apply({ type: "rename", key: "b", path: "target.bin" });
    assert.deepEqual(mergeReplica(base, local, remote), [
        { key: "b", path: "target.bin", content: [0, 255, 2] },
        { key: "a", path: "target (conflict {{a}}).bin", content: [0, 255, 1] }
    ]);
    local.apply({ type: "write", key: "a", content: [0, 255, 3] });
    remote.apply({ type: "write", key: "a", content: [0, 255, 4] });
    assert.deepEqual(
        mergeReplica(base, local, remote).find((doc) => doc.key === "a")!
            .content,
        [0, 255, 4]
    );
    assert.throws(
        () =>
            local.apply({
                type: "create",
                key: "b",
                path: "fresh.bin",
                content: "reused"
            }),
        /reused key/
    );
});

test("fresh campaigns bootstrap populated peers, assert empty vaults and retain divergence across reset boundaries", () => {
    const seen = new Set<string>();
    let empty = false,
        bareDelete = false,
        replaced = false,
        divergent = false,
        forcedRace = false,
        emptyAfterReset = false;
    for (let seed = 0; seed < 16; seed++) {
        const trace = generateTrace(seed, 24);
        const steps = traceTest(trace).steps;
        assert.deepEqual(
            traceTest(JSON.parse(serializeTrace(trace))),
            traceTest(trace)
        );
        assert(trace.program.initial.length > 0);
        assert.equal(trace.program.bootstrap!.locals.length, trace.clients);
        assert(
            steps.findIndex((step) => step.type === "seed-server") <
                steps.findIndex((step) => step.type === "enable-sync")
        );
        assert.equal(
            steps.filter((step) => step.type === "seed-local").length,
            trace.clients
        );
        for (const step of steps) {
            seen.add(step.type);
            if (step.type === "reset-client" || step.type === "reset-server")
                seen.add(`${step.type}:${step.mode}`);
            if (step.type === "assert-documents")
                empty ||= step.expected.length === 0;
        }
        for (let index = 0; index < steps.length; index++) {
            const step = steps[index];
            if (step.type !== "assert-documents" || step.expected.length !== 0)
                continue;
            const next = steps.findIndex(
                (candidate, after) =>
                    after > index && candidate.type === "assert-documents"
            );
            const after = steps[next];
            const between = steps.slice(index + 1, next);
            emptyAfterReset ||=
                after?.type === "assert-documents" &&
                after.expected.length === 0 &&
                between.some(
                    (candidate) => candidate.type === "reset-client"
                ) &&
                between.some((candidate) => candidate.type === "reset-server");
        }
        for (const epoch of trace.program.epochs) {
            bareDelete ||= epoch.actions.some(
                (action, i) =>
                    action.type === "delete" &&
                    epoch.actions[i + 1]?.type !== "create"
            );
            if (epoch.history?.type === "partition") {
                forcedRace ||= !!epoch.history.manifestRace;
                divergent ||=
                    epoch.history.rounds.length >= 3 &&
                    epoch.history.offline.length < trace.clients;
                replaced ||= epoch.history.rounds.some((round) =>
                    round.branches.some((branch) =>
                        branch.actions.some(
                            (action) =>
                                action.type === "rename" && action.replace
                        )
                    )
                );
            }
        }
    }
    for (const type of [
        "atomic-save",
        "assert-local-files",
        "assert-server-documents",
        "reset-client:soft",
        "reset-client:hard",
        "reset-server:soft",
        "reset-server:hard"
    ])
        assert(seen.has(type), `Missing ${type}`);
    assert(
        empty &&
            bareDelete &&
            replaced &&
            divergent &&
            forcedRace &&
            emptyAfterReset
    );
});

test("partition checkpoints preserve offline edits while the server independently evolves", () => {
    const program: Program = {
        clients: 3,
        cacheBytes: 0,
        initial: [
            { type: "create", key: "a", path: "a.bin", content: [0, 255, 1] }
        ],
        epochs: [
            {
                writer: 0,
                actions: [],
                history: {
                    type: "partition",
                    offline: [0],
                    reconnect: [0],
                    rounds: [
                        {
                            branches: [
                                {
                                    client: 0,
                                    actions: [
                                        {
                                            type: "rename",
                                            key: "a",
                                            path: "offline.bin"
                                        }
                                    ]
                                },
                                {
                                    client: 1,
                                    actions: [
                                        {
                                            type: "create",
                                            key: "b",
                                            path: "b.bin",
                                            content: [0, 255, 2]
                                        }
                                    ]
                                }
                            ]
                        },
                        {
                            branches: [
                                {
                                    client: 0,
                                    actions: [
                                        {
                                            type: "write",
                                            key: "a",
                                            content: [0, 255, 3]
                                        }
                                    ]
                                },
                                {
                                    client: 2,
                                    actions: [
                                        {
                                            type: "rename",
                                            key: "b",
                                            path: "remote.bin"
                                        }
                                    ]
                                }
                            ],
                            resetClient: { client: 0, mode: "hard" }
                        }
                    ]
                }
            }
        ]
    };
    const steps = compileProgram(program);
    const checks = steps.filter(
        (step) => step.type === "assert-local-files" && step.client === 0
    );
    const offlineCheckpoint = checks.at(-2);
    assert(offlineCheckpoint?.type === "assert-local-files");
    assert.deepEqual(offlineCheckpoint.expected, [
        { key: "a", path: "offline.bin", content: [0, 255, 3] }
    ]);
    const expected = steps
        .filter((step) => step.type === "assert-documents")
        .at(-1)!.expected;
    assert.deepEqual(expected, [
        { key: "b", path: "remote.bin", content: [0, 255, 2] },
        { key: "a", path: "offline.bin", content: [0, 255, 3] }
    ]);
});

test("history reduction recomputes complete expectations from the remaining branch actions", async () => {
    const program: Program = {
        clients: 3,
        cacheBytes: 0,
        initial: [
            { type: "create", key: "a", path: "a.bin", content: [0, 255, 1] }
        ],
        epochs: [
            {
                writer: 0,
                actions: [],
                history: {
                    type: "partition",
                    offline: [0],
                    reconnect: [0],
                    rounds: [
                        {
                            branches: [
                                {
                                    client: 0,
                                    actions: [
                                        {
                                            type: "write",
                                            key: "a",
                                            content: [0, 255, 2]
                                        },
                                        {
                                            type: "write",
                                            key: "a",
                                            content: [0, 255, 3]
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                }
            }
        ]
    };
    const reduced = await minimizeProgram(
        program,
        "trigger",
        async (candidate) => {
            const expected = compileProgram(candidate)
                .filter((step) => step.type === "assert-documents")
                .at(-1)!.expected;
            assert.equal(expected.length, 1);
            const failed = JSON.stringify(expected[0].content) === "[0,255,3]";
            return { success: !failed, error: failed ? "trigger" : undefined };
        },
        16
    );
    assert(reduced.attempts > 0);
    assert.equal(reduced.program.epochs[0].history!.type, "partition");
    assert(JSON.stringify(reduced.program).includes("[0,255,3]"));
    assert(!JSON.stringify(reduced.program).includes("[0,255,2]"));
});

test("only transport failures overlapping an injected server reset become expected", async () => {
    const network = new NetworkFaults();
    const failedFetch = network.wrap(async () => {
        throw new TypeError("fetch failed");
    });
    await assert.rejects(
        failedFetch("http://test/events-since"),
        /fetch failed/
    );
    assert(!network.isExpectedFailure("fetch failed"));
    network.beginServerReset();
    await assert.rejects(
        failedFetch("http://test/events-since"),
        /Injected server-reset/
    );
    const assertionFetch = network.wrap(async () => {
        throw new Error("oracle mismatch");
    });
    await assert.rejects(
        assertionFetch("http://test/events-since"),
        /oracle mismatch/
    );
    network.endServerReset();
    await assert.rejects(
        failedFetch("http://test/events-since"),
        /fetch failed/
    );
    assert(
        network.isExpectedFailure("Injected server-reset network failure 1")
    );
    assert(!network.isExpectedFailure("oracle mismatch"));
    for (const startsDuringReset of [false, true]) {
        const overlapping = new NetworkFaults();
        const started = Promise.withResolvers<void>();
        const response = Promise.withResolvers<Response>();
        const delayedFetch = overlapping.wrap(async () => {
            started.resolve();
            return response.promise;
        });
        if (startsDuringReset) overlapping.beginServerReset();
        const rejected = assert.rejects(
            delayedFetch("http://test/events-since"),
            /Injected server-reset/
        );
        await started.promise;
        if (!startsDuringReset) overlapping.beginServerReset();
        overlapping.endServerReset();
        response.reject(new TypeError("fetch failed"));
        await rejected;
    }
});
