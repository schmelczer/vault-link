import { endurance, interruptedUpgrade, watchedVault } from "./campaigns.ts";
import { contested, disputes } from "./contested.ts";
import { choices, commitOrders, referenceScenario } from "./reference.ts";
import { lifecycle } from "./properties.ts";
import { metamorphic, variants, comparable } from "./metamorphic.ts";
import { adapterCuts } from "./cuts.ts";
import { Coverage, pickSeed } from "./coverage.ts";
import { differentialProgram, type lineage } from "./differential.ts";
import { mutations } from "./mutations.ts";
import { mutationMatrix, selectMutations } from "./mutation-matrix.ts";
import { createExecutor } from "./execute.ts";
import type { Step, Scenario } from "./types.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
    mkdtempSync,
    readFileSync,
    writeFileSync,
    renameSync,
    readdirSync,
    mkdirSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
    competingWriteOrders,
    raceKinds,
    threeWriterOrders,
    threePreparedWriterOrders
} from "./corpus/recorded-race.ts";
import { snapshotRuntime } from "./runtime.ts";
import { exploreSchedules } from "./races.ts";
import { generate, profiles } from "./generate.ts";
import firstWriters from "./corpus/first-writers.ts";
import { recoveryCuts } from "./corpus/repeated-recovery.ts";
import { competingRenames } from "./corpus/competing-renames.ts";
import { rotation } from "./corpus/rename-cycle.ts";
import { serverImage } from "./server.ts";
import { validate } from "./validate.ts";

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        "file-bytes": { type: "string" },
        clients: { type: "string" },
        "join-files": { type: "string" },
        seed: { type: "string" },
        cases: { type: "string" },
        profile: { type: "string" },
        paired: { type: "boolean" },
        "duration-seconds": { type: "string" },
        rounds: { type: "string" },
        batches: { type: "string" },
        budget: { type: "string" },
        "max-schedules": { type: "string" },
        races: { type: "boolean" },
        sweep: { type: "boolean" },
        differential: { type: "boolean" },
        metamorphic: { type: "boolean" },
        explore: { type: "boolean" },
        "all-orders": { type: "boolean" },
        adapters: { type: "boolean" },
        endurance: { type: "boolean" },
        lifecycle: { type: "boolean" },
        mutations: { type: "boolean" },
        "mutation-matrix": { type: "string" },
        guided: { type: "boolean" },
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

const profile = profiles.find((mode) => mode === (values.profile ?? "mixed"));
assert(profile, "unknown generated profile");
const budget = integer(values.budget ?? 32_000_000, 1, Number.MAX_SAFE_INTEGER);
const rounds = integer(values.rounds ?? 4, 1, 10000);
const batches = integer(values.batches ?? 1, 1, Math.floor(10000 / rounds));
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

assert(
    [values.differential, values.metamorphic, values.lifecycle].filter(Boolean)
        .length <= 1,
    "choose one generated workload"
);

assert(
    !values["all-orders"] || values.explore,
    "--all-orders requires --explore"
);

const cases = integer(
    values.cases ??
        (!values.differential &&
        !values.metamorphic &&
        !values.lifecycle &&
        (files.length ||
            values.sweep ||
            values.races ||
            values.mutations ||
            values.explore ||
            values.adapters ||
            values.endurance)
            ? 0
            : 1),
    0,
    100000
);

assert(
    files.length + cases > 0 ||
        values.explore ||
        values.adapters ||
        values.endurance ||
        values.sweep ||
        values.races ||
        values.mutations,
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
const coverage = new Coverage();

const control = createExecutor({
    root,
    image,
    runtime,
    coverage,
    budget,
    shrink: values.shrink ?? false
});

const matrix = mutationMatrix(root, image, budget, runtime.directory);
const selected =
    values["mutation-matrix"] === undefined
        ? []
        : selectMutations(values["mutation-matrix"]);

async function execute(...args: Parameters<typeof control>) {
    const ok = await control(...args);

    if (ok) {
        for (const defect of selected) {
            await matrix(args[0], args[1], defect);
        }
    }

    return ok;
}

if (values.adapters) {
    await execute(watchedVault(seed, rounds), "watcher");
    await execute(interruptedUpgrade(seed, false), "upgrade-node");
    await execute(interruptedUpgrade(seed, true), "upgrade-cli");
}

if (values.endurance) {
    await execute(endurance(seed, rounds), "endurance");
}

if (values.explore) {
    for (const kind of disputes) {
        for (const first of ["A", "B"] as const) {
            for (const crash of [false, true]) {
                assert(
                    await execute(
                        contested(kind, first, seed, crash),
                        kind + "-" + first + "-" + crash
                    ),
                    "incorrect contested history"
                );
            }
        }
    }

    for (const [i, choice] of choices.entries()) {
        for (const cuts of [0, 1 + ((seed + i) % 3)]) {
            const scenario = referenceScenario(choice, seed, cuts);

            assert(
                await execute(scenario, "reference-" + choice + "-" + cuts),
                "unreachable reference history"
            );
        }

        if (values["all-orders"]) {
            for (const order of commitOrders) {
                const scenario = referenceScenario(choice, seed, 0, order);

                assert(
                    await execute(
                        scenario,
                        "reference-" + choice + "-" + order
                    ),
                    "incorrect reference order"
                );
            }
        }
    }
}

if (values.mutations) {
    const controls = new Map<Scenario, string>();
    const results: Record<string, string> = {};

    for (const defect of mutations) {
        if (!controls.has(defect.trace)) {
            assert(
                await control(defect.trace, "control-" + defect.label),
                "mutation control failed"
            );
            controls.set(defect.trace, "control-" + defect.label);
        }

        results[defect.label] = await matrix(
            defect.trace,
            controls.get(defect.trace)!,
            defect
        );
        writeFileSync(
            join(root, "mutations.json"),
            JSON.stringify(results, null, 2) + "\n"
        );
    }

    for (const [label, result] of Object.entries(results)) {
        assert.equal(result, "detected", label);
    }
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
    let uninterrupted: ReturnType<typeof lineage> | undefined;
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
            } else if ("lineage" in e) {
                uninterrupted = e.lineage;
            }
        }))
    ) {
        return;
    }

    assert(counts, "missing boundary counters");
    assert(uninterrupted, "missing uninterrupted history");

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
            let recovered: ReturnType<typeof lineage> | undefined;
            const passed = await execute(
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
                label + "-cut-" + ++cut,
                (event) => {
                    if ("lineage" in event) {
                        recovered = event.lineage;
                    }
                }
            );

            if (passed) {
                assert.deepEqual(
                    recovered,
                    uninterrupted,
                    `restart changed ${label} history at ${pattern} #${nth}`
                );
            }
        }
    }

    assert(cut > 0, "zero sweep coverage");

    console.log(label, "exercised all", cut, "selected I/O occurrences");
}

if (values.sweep) {
    for (const [name, trace] of adapterCuts()) {
        await execute(trace, "adapter-cut-" + name);
    }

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

    await crashSweep(
        "replace-delete",
        [
            ["freeze", "A"],
            ["write", "A", "replace.bin", "old version"],
            ["write", "A", "delete.bin", "deleted version"],
            ["start", "A"],
            ["start", "B"],
            ["settle"],
            ["disconnect", "A"],
            ["idle", "A"],
            ["arm", "A", "fetch", "before http GET vault-snapshot", "defer"],
            ["notify", "A", "replace.bin"],
            ["hit", "fetch"],
            ["write", "B", "replace.bin", "new version"],
            ["remove", "B", "delete.bin"],
            ["notify", "B", "replace.bin"],
            ["notify", "B", "delete.bin"],
            ["settle", ["B"]]
        ],
        ["release", "fetch"],
        4
    );

    await crashSweep("rotation", rotation, ["release", "fetch"], 7);
}

const start = performance.now();
const startedAt = new Date().toISOString();
let consecutive = 0;
let attempted = 0;
const candidates: number[] = [];
let queued = 0;

function program(s: number) {
    if (values.lifecycle) {
        return lifecycle(s, rounds);
    }

    if (values.metamorphic) {
        return metamorphic(s, "control");
    }

    return values.differential
        ? differentialProgram(s, rounds)
        : generate(s, rounds, clients, joinFiles, fileBytes, batches, profile);
}

async function generated(s: number) {
    const neighbor =
        values.guided &&
        duration !== undefined &&
        !values.metamorphic &&
        !values.differential &&
        !values.lifecycle &&
        attempted % 5 === 0
            ? coverage.neighbor(s)
            : undefined;
    const trace = neighbor ?? program(s);
    const label = (neighbor ? "neighbor-" : "seed-") + s;

    if (!values.differential && !values.metamorphic) {
        if (values.paired) {
            if (
                !(await execute(
                    { ...trace, audit: false },
                    label + "-standard"
                ))
            ) {
                return false;
            }

            return execute({ ...trace, audit: true }, label + "-strict");
        }

        return execute(trace, label);
    }

    async function compare(scenario: Scenario, suffix: string) {
        let observed: ReturnType<typeof lineage> | undefined;
        const ok = await execute(scenario, label + "-" + suffix, (event) => {
            if ("lineage" in event) {
                observed = event.lineage;
            }
        });

        assert(ok && observed, "missing adapter result for " + label);
        return observed;
    }

    if (values.metamorphic) {
        const control = comparable(await compare(trace, "control"), "control");

        for (const variant of variants.slice(1)) {
            const result = await compare(metamorphic(s, variant), variant);

            assert.deepEqual(
                comparable(result, variant),
                control,
                "inconsistent " + variant + " history for " + label
            );
        }

        return true;
    }

    const node = await compare({ ...trace, cli: [] }, "node");
    const cli = await compare({ ...trace, cli: ["A", "B", "Fresh"] }, "cli");

    assert.deepEqual(cli, node, "adapter history differs for " + label);

    if (values.paired) {
        for (const [suffix, adapters] of [
            ["node", []],
            ["cli", ["A", "B", "Fresh"]]
        ] as const) {
            const steps: Step[] = [];

            for (const step of trace.steps) {
                steps.push(step);

                if (
                    step[0] === "delta" ||
                    (step[0] === "settle" && step[1] === undefined)
                ) {
                    steps.push(["reload", "A"], ["reload", "B"], ["quiet"]);
                }
            }

            const reopened = await compare(
                { ...trace, cli: [...adapters], audit: true, steps },
                suffix + "-restart"
            );
            assert.deepEqual(
                reopened,
                node,
                "restart changed logical history for " + label
            );
        }
    }
    return true;
}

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
        batches,
        rounds,
        firstSeed: seed,
        profile,
        guided: !!values.guided,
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
        // Finite runs cover the complete requested range. A timed run
        // samples a fresh group every time so rare behavior gets more runs.
        if (duration !== undefined) {
            candidates.length = 0;
        }

        if (!candidates.length) {
            const width = values.guided && attempted ? 4 : 1;

            for (
                let i = 0;
                i < width && (duration !== undefined || queued < cases);
                i++
            ) {
                candidates.push((seed + queued++) >>> 0);
            }
        }

        const s =
            candidates.length === 1
                ? candidates.pop()!
                : pickSeed(candidates, coverage, program);
        attempted++;
        console.log("Seed", s);

        const passed = await generated(s);
        consecutive = passed ? consecutive + 1 : 0;
        saveCampaign(passed ? "running" : "failed");
    }

    saveCampaign(process.exitCode ? "failed" : "passed");
} catch (error) {
    saveCampaign("failed");
    throw error;
}
