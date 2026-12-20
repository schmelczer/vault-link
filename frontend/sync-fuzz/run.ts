import {
    errorOf,
    type Observation,
    type Step,
    type SchedulePoint,
    type Scenario
} from "./types.ts";
import type { Sandbox } from "./server.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
    mkdtempSync,
    readFileSync,
    writeFileSync,
    appendFileSync,
    existsSync,
    renameSync,
    readdirSync,
    mkdirSync,
    rmSync
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
    competingWriteOrders,
    raceKinds,
    threeWriterOrders,
    threePreparedWriterOrders
} from "./corpus/recorded-race.ts";
import { snapshotRuntime } from "./runtime.ts";
import { exploreSchedules } from "./races.ts";
import { generate } from "./generate.ts";
import firstWriters from "./corpus/first-writers.ts";
import { recoveryCuts } from "./corpus/repeated-recovery.ts";
import { competingRenames } from "./corpus/competing-renames.ts";
import { rotation } from "./corpus/rename-cycle.ts";
import { serverImage, sandbox, verifyMemory } from "./server.ts";
import { validate, replay } from "./scenario.ts";

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        "file-bytes": { type: "string" },
        clients: { type: "string" },
        "join-files": { type: "string" },
        seed: { type: "string" },
        cases: { type: "string" },
        "duration-seconds": { type: "string" },
        rounds: { type: "string" },
        budget: { type: "string" },
        "max-schedules": { type: "string" },
        races: { type: "boolean" },
        sweep: { type: "boolean" },
        artifacts: { type: "string" },
        runtime: { type: "string" },
        corpus: { type: "boolean" },
        shrink: { type: "boolean" }
    }
});

function integer(value: number | string, min: number, max: number) {
    const n = Number(value);

    assert(
        Number.isSafeInteger(n) && n >= min && n <= max,
        "integer out of range: " + value
    );

    return n;
}

const seed = integer(
    values.seed ?? randomBytes(4).readUInt32LE(),
    0,
    0xffffffff
);

const budget = integer(values.budget ?? 32_000_000, 1, Number.MAX_SAFE_INTEGER);
const rounds = integer(values.rounds ?? 4, 1, 10000);
const fileBytes = integer(values["file-bytes"] ?? 1024, 3, 1024 * 1024);
const clients =
    values.clients === undefined ? undefined : integer(values.clients, 2, 128);
const joinFiles =
    values["join-files"] === undefined
        ? undefined
        : integer(values["join-files"], 1, 10000);
const root = values.artifacts
    ? resolve(values.artifacts)
    : mkdtempSync(join(tmpdir(), "vault-link-traces-"));

mkdirSync(root, { recursive: true });
console.log("Artifacts", root);

const files = [...positionals];

if (values.corpus) {
    for (const folder of ["corpus", "witnesses"]) {
        const dir = fileURLToPath(
            new URL("./" + folder + "/", import.meta.url)
        );

        files.push(
            ...readdirSync(dir)
                .filter((f) => f.endsWith(".ts") || f.endsWith(".json"))
                .sort()
                .map((f) => join(dir, f))
        );
    }
}

const duration =
    values["duration-seconds"] === undefined
        ? undefined
        : integer(values["duration-seconds"], 1, 7 * 86400);

assert(
    duration === undefined || values.cases === undefined,
    "choose a case count or a duration"
);

const cases = integer(
    values.cases ?? (files.length || values.sweep || values.races ? 0 : 1),
    0,
    100000
);

assert(
    files.length + cases > 0 || values.sweep || values.races,
    "empty campaign"
);

process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));

const maxSchedules =
    values["max-schedules"] === undefined
        ? Infinity
        : integer(values["max-schedules"], 1, 100000);
const image = serverImage();
const runtime = snapshotRuntime(root, values.runtime);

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
    const observations: (number | [number, string, string])[] = [];

    const record = (e: Observation) => {
        if ("settled" in e) {
            observations.push(e.settled);
        }

        if ("scheduleStep" in e) {
            observations.push([e.scheduleStep, e.point[0], e.label]);
            const command = trace.steps[e.scheduleStep];

            assert(command?.[0] === "schedule");

            const order =
                grants.get(e.scheduleStep) ?? new Map<number, SchedulePoint>();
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
                trace.steps.some(([op, a]) => op === "arm" && a === "server")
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
    console.log(failure ? "FAIL" : "PASS", label, dir, JSON.stringify(result));

    return { failure, replayTrace, recording, scheduled, dir, observations };
}

// Infrastructure allocates a new container and temp root on every attempt.
// Keep document and request identities exact during replay. Reduction may
// remove earlier commands and change later deterministic UUID ordinals.
function signature(error: Error | undefined, shrinking = false) {
    const message = error?.message
        .replace(/(docker exec )[0-9a-f]{64}\b/g, "$1<container>")
        .replace(/(vault-link-actors-)[a-zA-Z0-9]{6}(?=[/\\])/g, "$1<temp>");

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
            'runtime="$here/' + relative(result.dir, runtime.directory) + '"',
            "export SYNC_FUZZ_IMAGE=" + image,
            'docker image inspect "$SYNC_FUZZ_IMAGE" >/dev/null 2>&1 || docker load -i "$here/../server-image.tar"',
            'if [ -f "$here/clients/sqlite-probe.so" ]; then export SYNC_FUZZ_PROBE="$here/clients/sqlite-probe.so"; fi',
            'exec node "$runtime/scripts/sync-fuzz/run.ts" "$here/' +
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
            sameObservations && signature(error) === signature(repeat.failure);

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
        return true;
    }

    process.exitCode = 1;

    if (!values.shrink) {
        return false;
    }

    let best = result.replayTrace,
        width = Math.floor(trace.steps.length / 2);

    while (width >= 1) {
        let reduced = false;

        for (let i = 0; i + width < best.steps.length; i++) {
            const smaller = {
                ...best,
                steps: best.steps.filter((_, j) => j < i || j >= i + width)
            };

            try {
                validate(smaller);
            } catch {
                continue;
            }

            if (
                signature((await run(smaller, "reduce")).failure, true) ===
                signature(error, true)
            ) {
                best = smaller;
                reduced = true;
                break;
            }
        }

        if (!reduced) {
            width = Math.floor(width / 2);
        }
    }

    writeFileSync(
        join(root, label + "-minimal.json"),
        JSON.stringify(best, null, 2) + "\n"
    );

    return false;
}

const builtInRacePath = fileURLToPath(
    new URL("./corpus/recorded-race.ts", import.meta.url)
);

for (const [i, file] of files.entries()) {
    // Authored TypeScript modules export a scenario; saved JSON traces are data.
    const trace: unknown = file.endsWith(".ts")
        ? (await import(pathToFileURL(resolve(file)).href)).default
        : JSON.parse(readFileSync(file, "utf8"));
    validate(trace);

    if (
        values.races &&
        positionals.includes(file) &&
        trace.steps.some(([op]) => op === "schedule")
    ) {
        await explore(
            resolve(file) === builtInRacePath
                ? competingWriteOrders()
                : exploreSchedules(trace),
            "replay-" + i
        );
    } else {
        await execute(trace, "replay-" + i);
    }
}

async function explore(candidates: Iterable<Scenario>, label: string) {
    let count = 0;

    for (const candidate of candidates) {
        if (count === maxSchedules) {
            process.exitCode = 1;
            console.error(
                label,
                "incomplete exploration at --max-schedules",
                count
            );

            return;
        }

        await execute(candidate, label + "-order-" + ++count);
    }

    console.log(label, "exercised every selected order:", count);
}

if (values.races && positionals.length === 0) {
    await explore(
        [competingRenames("A"), competingRenames("B")],
        "race-multi-file-renames"
    );

    for (const kind of raceKinds) {
        await explore(competingWriteOrders(kind), "race-" + kind);
    }

    await explore(exploreSchedules(firstWriters), "race-first-writers");
    await explore(threeWriterOrders(), "race-three-writers");
    await explore(threePreparedWriterOrders(), "race-three-prepared");
}

// Measure every occurrence in the selected I/O window, then restart the
// affected client from disk at that exact occurrence in a fresh sandbox.
async function crashSweep(
    label: string,
    prefix: Step[],
    trigger: Step,
    events: number
) {
    let counts: Record<string, number> | undefined;
    const baseline: Scenario = {
        version: 1,
        steps: [
            ...prefix,
            ["observe", "A"],
            trigger,
            ["settle"],
            ["report", "A"],
            ["quiet"]
        ]
    };

    if (
        !(await execute(baseline, label + "-baseline", (e) => {
            if ("counts" in e) {
                counts = e.counts;
            }
        }))
    ) {
        return;
    }

    assert(counts, "missing boundary counters");

    const occurrences = new Map<string, number>();

    for (const [name, n] of Object.entries(counts)) {
        if (
            !/^(?:(?:before|after) (?:fs|metadata|http) |deliver http |native:)/.test(
                name
            )
        ) {
            continue;
        }

        const pattern = name.replace(
            /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi,
            "*"
        );
        occurrences.set(pattern, (occurrences.get(pattern) ?? 0) + n);

        if (pattern.startsWith("native:staging:")) {
            const partial = pattern.replace(
                "native:staging:",
                "native:partial:"
            );
            occurrences.set(partial, (occurrences.get(partial) ?? 0) + n);
        }
    }

    let cut = 0;

    for (const [pattern, total] of occurrences) {
        for (let nth = 1; nth <= total; nth++) {
            await execute(
                {
                    version: 1,
                    steps: [
                        ...prefix,
                        [
                            "arm",
                            "A",
                            "cut",
                            pattern,
                            pattern.startsWith("native:") ? "hold" : "defer",
                            nth
                        ],
                        trigger,
                        ["hit", "cut"],
                        ["kill", "A"],
                        ["start", "A"],
                        ["start", "Fresh"],
                        ["settle"],
                        ["events", events],
                        ["quiet"]
                    ]
                },
                label + "-cut-" + ++cut
            );
        }
    }

    assert(cut > 0, "zero sweep coverage");

    console.log(label, "exercised all", cut, "selected I/O occurrences");
}

if (values.sweep) {
    let recoveryCut = 0;

    for (const trace of recoveryCuts()) {
        await execute(trace, "second-recovery-cut-" + ++recoveryCut);
    }

    await crashSweep(
        "publish",
        [
            ["freeze", "A"],
            ["start", "A"],
            ["settle"],
            ["disconnect", "A"],
            ["idle", "A"],
            ["write", "A", "sweep.md", "one durable edit"]
        ],
        ["notify", "A", "sweep.md"],
        1
    );

    await crashSweep(
        "conflict",
        [
            ["freeze", "A"],
            ["write", "A", "sweep.bin", "base"],
            ["start", "A"],
            ["start", "B"],
            ["settle"],
            ["disconnect", "A"],
            ["idle", "A"],
            ["arm", "A", "fetch", "before http GET vault-snapshot", "defer"],
            ["notify", "A", "sweep.bin"],
            ["hit", "fetch"],
            ["write", "A", "sweep.bin", "local edit"],
            ["write", "B", "sweep.bin", "remote edit"],
            ["notify", "B", "sweep.bin"],
            ["settle", ["B"]]
        ],
        ["release", "fetch"],
        3
    );

    await crashSweep("rotation", rotation, ["release", "fetch"], 7);
}

const start = performance.now();
const startedAt = new Date().toISOString();
let consecutive = 0;
let attempted = 0;

function saveCampaign(status: "running" | "failed" | "passed") {
    if (duration === undefined) {
        return;
    }

    const data = {
        status,
        startedAt,
        updatedAt: new Date().toISOString(),
        elapsedSeconds: (performance.now() - start) / 1000,
        durationSeconds: duration,
        firstSeed: seed,
        attempted,
        consecutive,
        image,
        runtime: runtime.directory
    };

    writeFileSync(
        join(root, "campaign.tmp"),
        JSON.stringify(data, null, 2) + "\n"
    );
    renameSync(join(root, "campaign.tmp"), join(root, "campaign.json"));
}

try {
    saveCampaign("running");

    while (
        duration === undefined
            ? attempted < cases
            : !process.exitCode && performance.now() - start < duration * 1000
    ) {
        const s = (seed + attempted++) >>> 0;
        console.log("Seed", s);

        const passed = await execute(
            generate(s, rounds, clients, joinFiles, fileBytes),
            "seed-" + s
        );
        consecutive = passed ? consecutive + 1 : 0;
        saveCampaign(passed ? "running" : "failed");
    }

    saveCampaign(process.exitCode ? "failed" : "passed");
} catch (error) {
    saveCampaign("failed");
    throw error;
}
