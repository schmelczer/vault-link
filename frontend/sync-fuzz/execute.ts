import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
    mkdtempSync,
    writeFileSync,
    appendFileSync,
    existsSync,
    renameSync,
    rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { snapshotRuntime } from "./runtime.ts";
import { replay } from "./scenario.ts";
import { shrinkScenario } from "./shrink.ts";
import { validate } from "./validate.ts";
import { observeFeatures, type Coverage } from "./coverage.ts";
import { sandbox, verifyMemory, type Sandbox } from "./server.ts";
import {
    errorOf,
    type Observation,
    type SchedulePoint,
    type Scenario
} from "./types.ts";

interface Campaign {
    root: string;
    image: string;
    runtime: ReturnType<typeof snapshotRuntime>;
    budget: number;
    shrink: boolean;
    coverage?: Coverage;
}

export function createExecutor({
    root,
    image,
    runtime,
    budget,
    shrink,
    coverage
}: Campaign) {
    async function run(
        trace: Scenario,
        label: string,
        onEvent?: (event: Observation) => void
    ) {
        const dir = mkdtempSync(join(root, label + "-"));

        writeFileSync(
            join(dir, "trace.json"),
            JSON.stringify(trace, null, 2) + "\n"
        );

        // Keep trace.json as the original input. Flush the replayable grant prefix
        // before unblocking each recorded operation, even on a later timeout.
        const replayTrace = structuredClone(trace);
        const recording = trace.steps.some(
            ([op, mode]) => op === "schedule" && mode === "record"
        );

        function saveReplay() {
            writeFileSync(
                join(dir, "replay.tmp"),
                JSON.stringify(replayTrace, null, 2)
            );
            renameSync(join(dir, "replay.tmp"), join(dir, "replay.json"));
        }

        const scheduled = trace.steps.some(([op]) => op === "schedule");

        if (scheduled) {
            for (const step of replayTrace.steps) {
                if (step[0] === "schedule") {
                    step[1] = "replay";
                }
            }

            saveReplay();
        }

        const grants = new Map<number, Map<number, SchedulePoint>>();
        const reached = new Set<string>();
        const observations: (number | [number, string, string])[] = [];

        const record = (e: Observation) => {
            observeFeatures(e, reached);

            if ("settled" in e) {
                observations.push(e.settled);
            }

            if ("scheduleStep" in e) {
                observations.push([e.scheduleStep, e.point[0], e.label]);
                const command = trace.steps[e.scheduleStep];

                assert(command?.[0] === "schedule");

                const order =
                    grants.get(e.scheduleStep) ??
                    new Map<number, SchedulePoint>();
                grants.set(e.scheduleStep, order);
                order.set(e.granted, [e.point[0], e.point[1], e.label]);

                const points = command[2];

                replayTrace.steps[e.scheduleStep] = [
                    "schedule",
                    "replay",
                    [
                        ...order.values(),
                        ...points.filter((_, index) => !order.has(index))
                    ]
                ];
                saveReplay();
            }

            onEvent?.(e);
            appendFileSync(join(dir, "events.jsonl"), JSON.stringify(e) + "\n");
        };

        const disk = mkdtempSync(join(tmpdir(), "vault-link-actors-"));
        let server: Sandbox | undefined,
            failure: Error | undefined,
            counters: Record<string, string> | undefined,
            peak: number | undefined,
            head: number | undefined;

        function recordFailure(cause: unknown) {
            const e = errorOf(cause);

            failure = failure
                ? new AggregateError(
                      [failure, e],
                      failure.message + "; " + e.message
                  )
                : e;
        }

        try {
            validate(trace);

            const power = trace.steps.some(
                (step) =>
                    step[1] === "server" &&
                    (step[0] === "powerloss" ||
                        (step[0] === "arm" && step[3].endsWith(" sector")))
            );

            server = await sandbox(
                image,
                randomUUID(),
                budget,
                trace.steps.some(([op]) => op === "storage"),
                power ||
                    trace.steps.some(
                        ([op, a]) => op === "arm" && a === "server"
                    )
                    ? disk
                    : undefined,
                power ? (trace.powerProfile ?? "discard") : undefined,
                trace.steps.some(([op]) => op === "server-prepared")
            );

            head = await replay(trace, server, disk, record, runtime.worker);
        } catch (e) {
            failure = errorOf(e);
        } finally {
            if (server) {
                try {
                    counters = server.memory();
                    peak = Number(counters["memory.peak"]);
                    verifyMemory(counters, budget);
                } catch (e) {
                    recordFailure(e);
                }

                if (failure) {
                    try {
                        writeFileSync(join(dir, "server.log"), server.logs());
                    } catch (e) {
                        recordFailure(e);
                    }

                    try {
                        server.saveDatabase(join(dir, "database"));
                    } catch (e) {
                        recordFailure(e);
                    }
                }

                try {
                    server.close();
                } catch (e) {
                    recordFailure(e);
                }
            }

            if (failure) {
                // The trace directory contains synthetic test files only.
                const { cpSync } = await import("node:fs");
                cpSync(disk, join(dir, "clients"), { recursive: true });
            }

            rmSync(disk, { recursive: true, force: true });
        }

        const result = {
            image,
            clientBundleSha256: runtime.clientBundleSha256,
            runtime: runtime.directory,
            head,
            counters,
            peakBytes: peak,
            budgetBytes: budget,
            error: failure?.message
        };

        writeFileSync(
            join(dir, "result.json"),
            JSON.stringify(result, null, 2) + "\n"
        );
        console.log(
            failure ? "FAIL" : "PASS",
            label,
            dir,
            JSON.stringify(result)
        );

        return {
            failure,
            replayTrace,
            recording,
            scheduled,
            dir,
            reached,
            observations
        };
    }

    // Infrastructure allocates a new container and temp root on every attempt.
    // Keep document and request identities exact during replay. Reduction may
    // remove earlier commands and change later deterministic UUID ordinals.
    function signature(error: Error | undefined, shrinking = false) {
        const step = shrinking && error?.message.match(/^step \d+ \["([^"]+)"/);
        const cause =
            step && error?.cause instanceof Error
                ? step[1] + ": " + error.cause.message
                : error?.message;
        const message = cause
            ?.replace(/(docker exec )[0-9a-f]{64}\b/g, "$1<container>")
            .replace(
                /(vault-link-actors-)[a-zA-Z0-9]{6}(?=[/\\])/g,
                "$1<temp>"
            );

        return shrinking
            ? message
                  ?.replace(/^step \d+ /, "")
                  .replace(
                      /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi,
                      "<uuid>"
                  )
            : message;
    }

    function saveReproducer(result: Awaited<ReturnType<typeof run>>) {
        const imageFile = join(root, "server-image.tar");
        if (!existsSync(imageFile)) {
            execFileSync("docker", ["save", "-o", imageFile + ".tmp", image]);
            renameSync(imageFile + ".tmp", imageFile);
        }

        const trace = result.scheduled ? "replay.json" : "trace.json";

        writeFileSync(
            join(result.dir, "replay.sh"),
            [
                "#!/usr/bin/env bash",
                "",
                "set -euo pipefail",
                "",
                'here=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)',
                'runtime="$here/' +
                    relative(result.dir, runtime.directory) +
                    '"',
                "export SYNC_FUZZ_IMAGE=" + image,
                'docker image inspect "$SYNC_FUZZ_IMAGE" >/dev/null 2>&1 || docker load -i "$here/../server-image.tar"',
                'if [ -f "$here/clients/sqlite-probe.so" ]; then export SYNC_FUZZ_PROBE="$here/clients/sqlite-probe.so"; fi',
                'exec node "$runtime/frontend/sync-fuzz/run.ts" "$here/' +
                    trace +
                    '" --runtime "$runtime" --budget ' +
                    budget,
                ""
            ].join("\n"),
            { mode: 0o755 }
        );
    }

    async function execute(
        trace: Scenario,
        label: string,
        onEvent?: (event: Observation) => void
    ) {
        const result = await run(trace, label, onEvent);
        const error = result.failure;

        if (error) {
            saveReproducer(result);
        }

        if (result.recording || error) {
            const repeat = await run(result.replayTrace, label + "-verify");

            const sameObservations = isDeepStrictEqual(
                result.observations,
                repeat.observations
            );
            const matched =
                sameObservations &&
                signature(error) === signature(repeat.failure);

            writeFileSync(
                join(result.dir, "reproduction.json"),
                JSON.stringify(
                    {
                        matched,
                        sameObservations,
                        original: error?.message ?? null,
                        replay: repeat.failure?.message ?? null,
                        replayDirectory: repeat.dir,
                        trace: join(
                            result.dir,
                            result.scheduled ? "replay.json" : "trace.json"
                        ),
                        runtime: runtime.directory,
                        image,
                        budget
                    },
                    null,
                    2
                )
            );

            if (!matched) {
                saveReproducer(result);
                console.error(
                    "Replay outcome diverged; compare",
                    result.dir,
                    repeat.dir
                );

                process.exitCode = 1;
                return false;
            }

            if (error) {
                console.log("Reproduced failure", label);
            }
        }

        if (!error) {
            if (coverage) {
                coverage.accept(
                    trace,
                    join(result.dir, "trace.json"),
                    result.reached
                );
                coverage.save(root);
            }

            return true;
        }

        process.exitCode = 1;

        if (!shrink) {
            return false;
        }

        const best = await shrinkScenario(
            result.replayTrace,
            async (candidate) => {
                const smaller = await run(candidate, "reduce");

                return (
                    signature(smaller.failure, true) === signature(error, true)
                );
            }
        );

        writeFileSync(
            join(root, label + "-minimal.json"),
            JSON.stringify(best, null, 2) + "\n"
        );

        return false;
    }

    return Object.assign(execute, { run });
}
