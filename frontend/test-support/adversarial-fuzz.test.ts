import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Logger } from "sync-client";
import { ServerControl } from "../deterministic-tests/src/server-control";
import { TestRunner } from "../deterministic-tests/src/test-runner";
import { generateAdversarialScenario } from "../test-client/src/adversarial-workload";
import {
    traceTest,
    serializeTrace,
    type StatefulTrace
} from "../test-client/src/workload";
import { generateStatefulTrace } from "../test-client/src/stateful-workload";
import { Random } from "./random";
import { NativeDisk } from "./native-disk";
import { NetworkFaults } from "./network";
import type { AdversarialScenario } from "../test-client/src/scenarios";
import { WorkerAgent } from "../deterministic-tests/src/worker-agent";
import type { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { DeterministicAgent } from "../deterministic-tests/src/deterministic-agent";
import type { NodeFileSystemOperations } from "../local-client-cli/src/node-filesystem";

test("repeated lost acknowledgements retry one identical request until all faults fire", async () => {
    const network = new NetworkFaults();
    const request = {
        method: "PUT",
        body: JSON.stringify({
            requestId: "stable",
            parentVersionId: 1,
            content: { type: "Snapshot", value: "AA==" }
        })
    };
    network.arm("content", "after", 3);
    const wrapped = network.wrap(async () =>
        Response.json({ type: "Accepted" })
    );
    for (let index = 0; index < 3; index++)
        await assert.rejects(
            wrapped("http://server/documents/id", request),
            /Injected/
        );
    await network.wait();
    assert.throws(() => network.assertConsumed(), /never retried/);
    await wrapped("http://server/documents/id", request);
    network.assertConsumed();
    assert.equal(network.requests.length, 4);
    assert.equal(
        new Set(network.requests.map((record) => JSON.stringify(record.body)))
            .size,
        1
    );
});

test("production adapter interruption after copy leaves both ordinary files discoverable", async () => {
    const disk = new NativeDisk();
    try {
        await disk.userWrite("from.bin", new Uint8Array([255, 3, 0]));
        let fired = false;
        disk.nativeBoundary = (label) => {
            if (label === "native:copied:from.bin->to.bin") {
                fired = true;
                throw new Error("process interrupted");
            }
        };
        await assert.rejects(
            disk.rename("from.bin", "to.bin"),
            /process interrupted/
        );
        assert(fired);
        assert.deepEqual(
            disk.userFiles(),
            new Map([
                ["from.bin", new Uint8Array([255, 3, 0])],
                ["to.bin", new Uint8Array([255, 3, 0])]
            ])
        );
    } finally {
        disk.dispose();
    }
});

test("native editor scan races are retryable while other adapter assertions remain fatal", async () => {
    const agent = new DeterministicAgent(0, {}, () => {}, "node");
    const disk = agent.disk;
    const classification = agent as unknown as {
        isRetryableFailure(message: string): boolean;
    };
    try {
        await disk.userWrite("from.bin", new Uint8Array([255, 1]));
        const adapter = (
            disk as unknown as { adapter: NodeFileSystemOperations }
        ).adapter;
        const stat = adapter.stat.bind(adapter);
        adapter.stat = async (relative) => {
            if (relative === "from.bin")
                await disk.userRename("from.bin", "to.bin");
            return stat(relative);
        };
        await assert.rejects(disk.listFilesRecursively(), (error: unknown) => {
            assert(error instanceof Error);
            assert.match(error.message, /^File changed during scan: from.bin$/);
            assert(classification.isRetryableFailure(String(error)));
            assert(
                classification.isRetryableFailure(
                    `Sync paused for retry: ${String(error)}`
                )
            );
            return true;
        });
        assert(
            classification.isRetryableFailure(
                "AssertionError [ERR_ASSERTION]: File changed during read"
            )
        );
        assert(
            !classification.isRetryableFailure(
                "AssertionError [ERR_ASSERTION]: Unsafe path: from.bin"
            )
        );
        assert(
            !classification.isRetryableFailure(
                "AssertionError [ERR_ASSERTION]: File changed during scan"
            )
        );
    } finally {
        await agent.cleanup();
    }
});

test(
    "new fuzz scenarios replay against real servers in live worker runtimes",
    { timeout: 240_000 },
    async (t) => {
        const logger = new Logger();
        const root = path.resolve(__dirname, "../..");
        const server = new ServerControl(
            path.join(root, "sync-server/target/release/sync_server"),
            path.join(root, "sync-server/config-e2e.yml"),
            logger
        );
        const artifacts = fs.mkdtempSync(
            path.join(os.tmpdir(), "vault-link-adversarial-")
        );
        t.after(() => server.stop());
        await server.start();
        const worker = () =>
            new WorkerAgent(
                0,
                {
                    isSyncEnabled: false,
                    token: "test-token-change-me",
                    remoteUri: server.remoteUri,
                    vaultName: `worker-control-${randomUUID()}`
                },
                () => {},
                "memory"
            );
        await t.test(
            "forwarded worker control errors reach the next awaited command",
            async () => {
                const agent = worker();
                try {
                    await agent.init();
                    agent.network.hold({
                        kind: "content",
                        point: "before",
                        responseType: "Accepted"
                    });
                    await assert.rejects(
                        agent.drainNotifications(),
                        /Response predicates require an after-response checkpoint/
                    );
                } finally {
                    await agent.cleanup();
                }
            }
        );
        await t.test(
            "commands fail promptly after a worker exits",
            { timeout: 5_000 },
            async () => {
                const agent = worker();
                await agent.init();
                const runtime = (agent as unknown as { worker: Worker }).worker;
                await runtime.terminate();
                await assert.rejects(
                    agent.drainNotifications(),
                    /Worker runtime exited/
                );
                await assert.rejects(agent.cleanup(), /Worker runtime exited/);
            }
        );
        for (const backend of ["memory", "node"] as const) {
            const runScenario = async (
                name: string,
                scenario: AdversarialScenario
            ): Promise<void> => {
                const trace: StatefulTrace = {
                    version: 2,
                    seed: 0,
                    iterations: 1,
                    clients: 3,
                    program: {
                        clients: 3,
                        cacheBytes: 65536,
                        initial: [],
                        filesystem: backend,
                        runtime: "worker",
                        epochs: [
                            { writer: scenario.writer, actions: [], scenario }
                        ]
                    }
                };
                const result = await new TestRunner(
                    server,
                    logger,
                    "test-token-change-me",
                    server.remoteUri
                ).runTest(name, traceTest(trace));
                if (!result.success) {
                    fs.writeFileSync(
                        path.join(artifacts, `${name}.json`),
                        serializeTrace(trace)
                    );
                    fs.writeFileSync(
                        path.join(artifacts, `${name}-result.json`),
                        JSON.stringify(result, null, 2)
                    );
                }
                assert(
                    result.success,
                    `${result.error}; artifacts: ${artifacts}`
                );
            };
            const generate = (family: number): AdversarialScenario => {
                let serial = 0;
                return generateAdversarialScenario(
                    new Random(family),
                    family,
                    0,
                    1,
                    "scenario",
                    () => `id${serial++}`,
                    backend
                );
            };
            for (let family = 24; family <= 31; family++) {
                await t.test(
                    `${backend} family ${family}`,
                    { timeout: 60_000 },
                    async () => {
                        await runScenario(
                            `${backend}-${family}`,
                            generate(family)
                        );
                    }
                );
            }
            for (const point of ["before", "after"] as const) {
                for (const saveFailures of ["before", "durable"] as const) {
                    await t.test(
                        `${backend} active reset ${point} with ${saveFailures} saves`,
                        async () => {
                            const scenario = generate(25);
                            assert(scenario.type === "pipeline");
                            scenario.point = point;
                            scenario.saveFailures = saveFailures;
                            await runScenario(
                                `${backend}-pipeline-${point}-${saveFailures}`,
                                scenario
                            );
                        }
                    );
                }
            }
            for (const [point, operation, destination] of [
                ["read:snapshot:$old", "write", "scenario/moved.bin"],
                ["before:mkdir:$new", "rename", "scenario/new-parent"],
                ["before:write:$old", "write", "scenario/moved.bin"],
                ["durable:write:$old", "write", "scenario/moved.bin"],
                ["before:rename:$old->$new", "rename", "scenario/moved.bin"],
                ["before:unlink:$old", "delete", "scenario/moved.bin"]
            ] as const) {
                await t.test(`${backend} editor during ${point}`, async () => {
                    const scenario = generate(28);
                    assert(scenario.type === "application");
                    scenario.point = point;
                    scenario.operation = operation;
                    scenario.path = destination;
                    await runScenario(
                        `${backend}-application-${point.replaceAll(/[:/$>]/g, "-")}`,
                        scenario
                    );
                });
            }
            for (let mode = 0; mode < 4; mode++) {
                await t.test(`${backend} classification ${mode}`, async () => {
                    const scenario = generate(26);
                    assert(scenario.type === "classification");
                    scenario.initial[0].content =
                        mode === 0 ? [255, 0] : "header\nBASE\nfooter\n";
                    scenario.local =
                        mode === 1 ? [255, 1] : "header\nLOCAL\nfooter\n";
                    scenario.remote =
                        mode === 2 ? [255, 2] : "header\nREMOTE\nfooter\n";
                    scenario.path = `scenario/classified.${mode === 3 ? "bin" : "md"}`;
                    await runScenario(
                        `${backend}-classification-${mode}`,
                        scenario
                    );
                });
            }
            if (backend === "node") {
                for (const point of [
                    "native:truncated",
                    "native:partial-write",
                    "native:copied",
                    "native:unlinked"
                ] as const) {
                    await t.test(`node crash at ${point}`, async () => {
                        const scenario = generate(30);
                        assert(scenario.type === "native-crash");
                        scenario.point = point;
                        await runScenario(
                            `node-${point.replaceAll(":", "-")}`,
                            scenario
                        );
                    });
                }
            }
            await t.test(`${backend} divergent first contact`, async () => {
                const trace = generateStatefulTrace(
                    backend === "node" ? 1 : 0,
                    0
                );
                const result = await new TestRunner(
                    server,
                    logger,
                    "test-token-change-me",
                    server.remoteUri
                ).runTest("bootstrap", traceTest(trace));
                if (!result.success) {
                    fs.writeFileSync(
                        path.join(
                            artifacts,
                            `${backend}-bootstrap-result.json`
                        ),
                        JSON.stringify(result, null, 2)
                    );
                }
                assert(
                    result.success,
                    `${result.error}; artifacts: ${artifacts}`
                );
            });
        }
    }
);
