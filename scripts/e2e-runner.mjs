import { randomInt } from "node:crypto";
import { spawn } from "node:child_process";
import {
    createWriteStream,
    mkdirSync,
    mkdtempSync,
    writeFileSync,
    readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export function parseOptions(env = process.env) {
    const workers = positive(env.E2E_WORKERS ?? "1", "E2E_WORKERS");

    if (workers > 32) throw new Error("E2E_WORKERS must be at most 32");

    const seedValue =
        env.E2E_SEED ?? String(randomInt(0, 0x100000000 - workers + 1));
    const seed = Number(seedValue);

    if (
        !/^\d+$/.test(seedValue) ||
        !Number.isInteger(seed) ||
        seed < 0 ||
        seed + workers - 1 > 0xffffffff
    ) {
        throw new Error("E2E_SEED range must fit uint32");
    }

    const iterations = positive(env.E2E_ITERATIONS ?? "25", "E2E_ITERATIONS");
    if (iterations > 10000)
        throw new Error("E2E_ITERATIONS must be at most 10000");

    const duration = env.E2E_DURATION_SECONDS
        ? positive(env.E2E_DURATION_SECONDS, "E2E_DURATION_SECONDS")
        : 0;

    if (duration > 7 * 86400)
        throw new Error("E2E_DURATION_SECONDS must be at most 7 days");

    // Timed campaigns finish the last scenario and save its replay before exiting.
    const timeout = positive(
        env.E2E_TIMEOUT_SECONDS ?? duration + 900,
        "E2E_TIMEOUT_SECONDS",
    );

    if (timeout <= duration)
        throw new Error("E2E_TIMEOUT_SECONDS must exceed E2E_DURATION_SECONDS");

    return { workers, seed, iterations, duration, timeout: timeout * 1000 };
}

export function workerPlan({ seed, workers, iterations, duration }, index) {
    // Timed workers increment their seed after each case. Space their starting
    // points across the uint32 range so they don't replay each other's cases.
    const stride = duration ? Math.floor(0x100000000 / workers) : 1;
    const firstSeed = (seed + index * stride) >>> 0;

    return {
        name: `fuzz-${firstSeed}`,
        args: [
            "--seed",
            String(firstSeed),
            "--rounds",
            String(iterations),
            ...(duration
                ? ["--duration-seconds", String(duration)]
                : ["--cases", "1"]),
        ],
    };
}

export async function runCommand(
    command,
    args,
    { cwd, logPath, timeout, active = new Set(), env = process.env },
) {
    const log = createWriteStream(logPath, { flags: "w" });
    const child = spawn(command, args, {
        cwd,
        env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
    });

    let logError;

    log.on("error", (error) => {
        logError = error;
        killOwned(child, "SIGTERM");
    });

    active.add(child);
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });

    let timedOut = false;
    let hardKill;

    const timer = setTimeout(() => {
        timedOut = true;
        killOwned(child, "SIGTERM");
        hardKill = setTimeout(() => killOwned(child, "SIGKILL"), 5_000);
    }, timeout);

    let spawnError;

    child.once("error", (error) => {
        spawnError = error;
    });

    try {
        const result = await new Promise((resolveResult) =>
            child.once("close", (code, signal) =>
                resolveResult({ code, signal }),
            ),
        );

        if (!logError) {
            await new Promise((resolveLog) => {
                log.once("error", resolveLog);
                log.end(resolveLog);
            });
        }

        return {
            command,
            args,
            ...result,
            timedOut,
            error: spawnError?.message ?? logError?.message,
            success: result.code === 0 && !timedOut && !spawnError && !logError,
        };
    } finally {
        clearTimeout(timer);
        clearTimeout(hardKill);
        active.delete(child);
    }
}

function killOwned(child, signal) {
    if (!child.pid) {
        return;
    }

    try {
        if (process.platform === "win32") {
            child.kill(signal);
        } else {
            process.kill(-child.pid, signal); // the group created by this spawn
        }
    } catch (error) {
        if (error.code !== "ESRCH") {
            throw error;
        }
    }
}

function positive(value, label) {
    const result = Number(value);

    if (
        !/^\d+$/.test(String(value)) ||
        !Number.isSafeInteger(result) ||
        result < 1
    )
        throw new Error(`${label} must be a positive integer`);

    return result;
}

async function main() {
    const { values } = parseArgs({
        options: { prebuilt: { type: "boolean" } },
    });
    const options = parseOptions();
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const artifacts = process.env.E2E_ARTIFACTS
        ? resolve(process.env.E2E_ARTIFACTS)
        : mkdtempSync(join(tmpdir(), "vault-link-e2e-"));

    mkdirSync(artifacts, { recursive: true });
    console.log(`Artifacts: ${artifacts}`);
    console.log(
        `Seed: ${options.seed}, workers: ${options.workers}, rounds per case: ${options.iterations}`,
    );

    const active = new Set();
    let interrupted = false;

    const stop = () => {
        interrupted = true;

        for (const child of active) killOwned(child, "SIGTERM");
    };

    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);

    process.on("exit", () => {
        for (const child of active) killOwned(child, "SIGKILL");
    });

    const results = [];

    const run = async (name, command, args, cwd = root, env = process.env) => {
        if (interrupted) {
            throw new Error("Interrupted");
        }

        const logPath = join(artifacts, `${name}.log`);

        const result = await runCommand(command, args, {
            cwd,
            logPath,
            timeout: options.timeout,
            active,
            env,
        });

        results.push({ name, ...result });
        writeFileSync(
            join(artifacts, "results.json"),
            JSON.stringify({ options, results }, null, 2),
        );

        console.log(`${result.success ? "PASS" : "FAIL"} ${name}: ${logPath}`);
        return result.success;
    };

    const frontend = join(root, "frontend");

    if (
        !values.prebuilt &&
        !(await run(
            "build-client",
            "npm",
            ["run", "build", "-w", "sync-client"],
            frontend,
        ))
    ) {
        throw new Error(
            "Client build failed. Install dependencies with npm ci in frontend/.",
        );
    }

    // Share the same release image across workers without racing on a mutable Docker tag.
    let image = process.env.SYNC_FUZZ_IMAGE;

    if (!image) {
        const imageFile = join(artifacts, "server-image.id");

        if (
            !(await run("build-server", "docker", [
                "build",
                "--iidfile",
                imageFile,
                "-f",
                "sync-server/Dockerfile",
                ".",
            ]))
        ) {
            throw new Error("Server image build failed");
        }

        image = readFileSync(imageFile, "utf8").trim();
    }

    await Promise.all(
        Array.from({ length: options.workers }, (_, i) => {
            const { name, args } = workerPlan(options, i);

            return run(
                name,
                process.execPath,
                [
                    join(frontend, "sync-fuzz/run.ts"),
                    ...args,
                    "--artifacts",
                    join(artifacts, name),
                ],
                root,
                { ...process.env, SYNC_FUZZ_IMAGE: image },
            );
        }),
    );

    if (interrupted || results.some((result) => !result.success)) {
        throw new Error(
            `Tests failed; inspect ${join(artifacts, "results.json")}`,
        );
    }

    console.log("All E2E workers passed");
}

if (import.meta.main) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
