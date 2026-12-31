import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOptions, runCommand, workerPlan } from "./e2e-runner.mjs";

test("the clean-install lockfile includes every workspace and its declared dependencies", () => {
    const frontend = new URL("../frontend/", import.meta.url);

    const readJson = (path) =>
        JSON.parse(readFileSync(new URL(path, frontend), "utf8"));

    const root = readJson("package.json");
    const lock = readJson("package-lock.json");

    assert.deepEqual(lock.packages[""].workspaces, root.workspaces);

    for (const workspace of ["", ...root.workspaces]) {
        const manifest = workspace
            ? readJson(`${workspace}/package.json`)
            : root;
        const locked = lock.packages[workspace];

        assert(locked, `Missing workspace from lockfile: ${workspace}`);

        for (const field of [
            "dependencies",
            "devDependencies",
            "optionalDependencies",
            "peerDependencies",
        ])
            assert.deepEqual(
                locked[field] ?? {},
                manifest[field] ?? {},
                `Stale ${workspace || "root"} ${field}; regenerate the lockfile before CI`,
            );

        if (workspace) {
            assert.equal(locked.version, manifest.version);
            assert.deepEqual(lock.packages[`node_modules/${manifest.name}`], {
                resolved: workspace,
                link: true,
            });
        }
    }
});

test("CI builds once, runs nightly campaigns and collects replay artifacts on failure", () => {
    const workflow = readFileSync(
        new URL("../.forgejo/workflows/e2e.yml", import.meta.url),
        "utf8",
    );

    // Guard the workflow/runner contract without requiring a CI service or
    // installing dependencies just to run the runner's own tests.
    const steps = workflow.split(/^      - /m);
    const stepFor = (command) => {
        const matches = steps.filter((step) => step.includes(command));

        assert.equal(matches.length, 1, `Expected one step for ${command}`);
        return steps.indexOf(matches[0]);
    };

    const replay = stepFor("sync-fuzz/run.ts --corpus --races");
    const sweep = stepFor("sync-fuzz/run.ts --sweep");
    const e2e = stepFor("scripts/e2e-runner.mjs --prebuilt");

    for (const command of ["npm --prefix frontend run build", "docker build "]) {
        const build = stepFor(command);

        assert(build > 0 && build < replay && build < sweep && build < e2e);
    }

    assert.match(steps[sweep], /if: github.event_name == 'schedule'/);
    assert.match(
        steps[e2e],
        /E2E_DURATION_SECONDS: .*github.event_name == 'schedule' && '28800' \|\| ''/,
    );
    assert.match(workflow, /^  E2E_ARTIFACTS: logs\/e2e\s*$/m);
    assert.match(workflow, /^  E2E_WORKERS: 8\s*$/m);

    const upload = steps.find((step) => step.includes("/upload-artifact@"));

    assert(upload, "CI must collect diagnostics");
    assert.match(upload, /if: always\(\)/);
    assert.match(upload, /path: \$\{\{ env\.E2E_ARTIFACTS \}\}/);
    assert.doesNotMatch(
        workflow,
        /cargo run|SERVER_PID|scripts\/clean-up\.sh/,
        "The runner owns server lifecycle and isolated temporary databases",
    );
});

test("e2e observes exit codes, spawn errors, logs and bounded timeout", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vault-link-runner-test-"));

    try {
        const options = {
            cwd: directory,
            logPath: join(directory, "run.log"),
            timeout: 5_000,
        };

        const failed = await runCommand(
            process.execPath,
            ["-e", "console.log('last line'); process.exitCode = 7"],
            options,
        );

        assert.equal(failed.code, 7);
        assert.equal(failed.success, false);
        assert.equal(readFileSync(options.logPath, "utf8").trim(), "last line");

        const missing = await runCommand(
            join(directory, "missing-command"),
            [],
            options,
        );

        assert.equal(missing.success, false);
        assert(missing.error);

        const badLog = await runCommand(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            { ...options, logPath: directory },
        );

        assert(!badLog.success);
        assert(badLog.error);

        const timedOut = await runCommand(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            { ...options, timeout: 40 },
        );

        assert(timedOut.timedOut);
        assert(!timedOut.success);
        assert(
            (
                await runCommand(
                    process.execPath,
                    ["-e", "process.exit(0)"],
                    options,
                )
            ).success,
        );
    } finally {
        rmSync(directory, { recursive: true });
    }
});

test("campaigns support replayable explicit seeds and fresh default seeds", () => {
    const explicit = parseOptions({ E2E_SEED: "42", E2E_WORKERS: "8" });
    const fresh = parseOptions({ E2E_WORKERS: "8" });

    assert.equal(explicit.seed, 42);
    assert(
        Number.isInteger(fresh.seed) &&
            fresh.seed >= 0 &&
            fresh.seed + 7 <= 0xffffffff,
    );
    assert.throws(() => parseOptions({ E2E_WORKERS: "33" }), /at most 32/);
    assert.throws(
        () => parseOptions({ E2E_WORKERS: "2", E2E_SEED: "4294967295" }),
        /uint32/,
    );
    assert.throws(
        () => parseOptions({ E2E_ITERATIONS: "10001" }),
        /at most 10000/,
    );
});

test("short runs generate one case per worker with adjacent seeds", () => {
    const options = parseOptions({
        E2E_SEED: "42",
        E2E_WORKERS: "8",
        E2E_DURATION_SECONDS: "",
    });

    const { args } = workerPlan(options, 1);

    assert.deepEqual(args, ["--seed", "43", "--rounds", "25", "--cases", "1"]);
    assert.equal(options.timeout, 900_000);
});

test("timed workers get distinct seed ranges and time to finish the last case", () => {
    const env = {
        E2E_SEED: "4294967288",
        E2E_WORKERS: "8",
        E2E_DURATION_SECONDS: "28800",
    };
    const options = parseOptions(env);

    const plans = Array.from({ length: 8 }, (_, i) => workerPlan(options, i));

    assert.equal(new Set(plans.map((plan) => plan.name)).size, 8);
    assert.deepEqual(plans[1].args, [
        "--seed",
        "536870904",
        "--rounds",
        "25",
        "--duration-seconds",
        "28800",
    ]);
    assert(options.timeout > 8 * 60 * 60 * 1000);
    assert.throws(
        () => parseOptions({ ...env, E2E_TIMEOUT_SECONDS: "28800" }),
        /must exceed/,
    );
    assert.throws(
        () => parseOptions({ E2E_DURATION_SECONDS: "0" }),
        /positive integer/,
    );
});

test("invoking the runner through a symlink propagates startup failures", () => {
    const directory = mkdtempSync(join(tmpdir(), "vault-link-launch-"));

    try {
        const entry = join(directory, "runner.mjs");
        symlinkSync(new URL("./e2e-runner.mjs", import.meta.url), entry);

        const result = spawnSync(process.execPath, [entry], {
            env: { ...process.env, E2E_WORKERS: "0" },
            encoding: "utf8",
        });

        assert.equal(result.status, 1);
        assert.match(result.stderr, /E2E_WORKERS must be a positive integer/);
    } finally {
        rmSync(directory, { recursive: true });
    }
});
