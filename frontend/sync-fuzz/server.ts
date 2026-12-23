import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import timers from "node:timers/promises";
import { stallTimeoutMs } from "./actor.ts";
import { installProbe } from "./sqlite-probe.ts";
import { errorOf, type Fault, type PowerProfile } from "./types.ts";

export function serverImage() {
    assert.equal(
        docker("info", "-f", "{{.CgroupVersion}}"),
        "2",
        "Linux cgroup v2 required"
    );

    const selected = process.env.SYNC_FUZZ_IMAGE;

    if (selected) {
        const inspect = () =>
            docker("image", "inspect", "-f", "{{.Id}}", selected);

        try {
            return inspect();
        } catch {
            docker("pull", selected);
            return inspect();
        }
    }

    return execFileSync(
        "docker",
        [
            "build",
            "-q",
            "-f",
            fileURLToPath(
                new URL("../../sync-server/Dockerfile", import.meta.url)
            ),
            fileURLToPath(new URL("../../", import.meta.url))
        ],
        { encoding: "utf8" }
    ).trim();
}

export function verifyMemory(
    counts: Record<string, string | undefined>,
    budget: number
) {
    const limit = Math.floor((budget * 15) / 16);
    const peak = Number(counts["memory.peak"]);

    assert(
        peak > 0 && peak < budget,
        "memory.peak=" + peak + " budget=" + budget
    );
    assert(
        Number(counts["memory.max"]) > 0 &&
            Number(counts["memory.max"]) <= limit
    );
    assert.equal(counts["memory.swap.max"], "0");
    assert.equal(counts.oom, "0", "cgroup OOM");
    assert.equal(counts.oom_kill, "0", "server OOM-killed");

    return peak;
}

export async function waitForServer(
    server: Pick<Sandbox, "get" | "logs">,
    deadline = AbortSignal.timeout(stallTimeoutMs)
) {
    // After a power cut the server flushes the restored directories before
    // listening. Bound the whole wait, including any in-flight config request.
    let lastFailure = "no response";

    while (!deadline.aborted) {
        try {
            const response = await server.get("/config", deadline);

            if ((await response.json()).isAuthenticated === true) {
                return;
            }

            lastFailure = "config did not authenticate the test user";
        } catch (error) {
            lastFailure = errorOf(error).message;
        }

        if (!deadline.aborted) {
            await timers.setTimeout(50);
        }
    }

    throw Error(`server failed to start: ${lastFailure}\n${server.logs()}`);
}

// One private cgroup and bounded filesystem per history. The keeper survives
// sync-server SIGKILL, so both WAL contents and kernel peak counters survive.
export async function sandbox(
    image: string,
    token: string,
    budget: number,
    exhaustStorage: boolean,
    probeDir?: string,
    powerProfile?: PowerProfile,
    observePreparation = false
) {
    const limit = Math.floor((budget * 15) / 16);
    const id = docker(
        "run",
        "-d",
        "--memory",
        String(limit),
        "--memory-swap",
        String(limit),
        "--cpus=1",
        "--no-healthcheck",
        ...(exhaustStorage ? ["--tmpfs", "/db:rw,size=4m"] : ["-v", "/db"]),
        "-p",
        "127.0.0.1::3000",
        "--entrypoint",
        "sleep",
        image,
        "infinity"
    );
    const exec = (...args: string[]) => docker("exec", id, ...args);
    const cleanup = () => docker("rm", "-fv", id);

    process.once("exit", cleanup);
    const base = "http://" + docker("port", id, "3000/tcp");
    let running = false,
        generation = 0;

    const server = {
        base,
        token,

        async start(): Promise<void> {
            assert(!running, "server already running");

            docker(
                "exec",
                "-d",
                ...(observePreparation
                    ? ["-e", "RUST_LOG=sync_server::vault::update=debug"]
                    : []),
                ...(probeDir ? ["-e", "LD_PRELOAD=/tmp/probe.so"] : []),
                ...(powerProfile
                    ? ["-e", "VL_POWER_PROFILE=" + powerProfile]
                    : []),
                id,
                "sh",
                "-ec",
                "echo $$ > /tmp/server.pid; exec /app/sync_server /tmp/config.json >>/tmp/server.log 2>&1"
            );

            await waitForServer(server);
            running = true;
        },

        kill() {
            assert(running, "server already down");

            exec(
                "sh",
                "-ec",
                'p=$(cat /tmp/server.pid); kill -KILL "$p"; while kill -0 "$p" 2>/dev/null; do sleep 0.01; done'
            );
            running = false;
        },

        powerloss() {
            assert(powerProfile, "power model was not enabled");

            server.kill();

            // Discard the entire volatile namespace, including the shared-memory
            // WAL index. SQLite reconstructs the index on its next real open.
            exec(
                "sh",
                "-ec",
                [
                    "rm -rf /db/vaults/vaults",
                    "mkdir -p /db/vaults/vaults",
                    "rm -f /tmp/vl-media/.syncing",
                    "cp -a /tmp/vl-media/. /db/vaults/vaults/"
                ].join(" && ")
            );
        },

        arm(pattern: string, effect: Fault, nth: number) {
            assert(
                probeDir &&
                    /^(?:(?:before|after) (?:db|wal) (?:write|sync)|after (?:db|wal) sector)$/.test(
                        pattern
                    )
            );
            assert(
                effect === "hold" ||
                    (typeof effect === "object" && "error" in effect)
            );

            const mode = effect === "hold" ? effect : effect.error;
            assert(["hold", "ENOSPC", "EIO"].includes(mode));

            exec(
                "sh",
                "-ec",
                'cd /tmp/vl-fault; test ! -e rule; rm -f hit release; echo "$1" > next; mv next rule',
                "arm",
                pattern + " " + mode + " " + nth + " " + ++generation
            );
        },

        async hit() {
            await promisify(execFile)(
                "docker",
                [
                    "exec",
                    id,
                    "sh",
                    "-ec",
                    'i=0; until test -e /tmp/vl-fault/hit; do i=$((i+1)); test "$i" -lt 800 || exit 1; sleep 0.01; done'
                ],
                { timeout: 20000 }
            );
        },

        async prepared(requestId: string) {
            assert(observePreparation);

            await promisify(execFile)(
                "docker",
                [
                    "exec",
                    id,
                    "sh",
                    "-ec",
                    'i=0; until grep -Fq "Prepared document update $1 for commit" /tmp/server.log; do i=$((i+1)); test "$i" -lt 800 || exit 1; sleep 0.01; done',
                    "prepared",
                    requestId
                ],
                { timeout: 20000 }
            );
        },

        release() {
            exec("touch", "/tmp/vl-fault/release-" + generation);
        },

        storage(action: "full" | "free") {
            if (action === "full") {
                exec(
                    "sh",
                    "-ec",
                    'dd if=/dev/zero of=/db/.filler bs=4096 2>/tmp/dd-error && exit 1; grep -q "No space left" /tmp/dd-error'
                );
            } else {
                assert.equal(action, "free");

                exec("rm", "/db/.filler");
            }
        },

        backup(name: string, restore: boolean) {
            assert(!running, "stop server before backup/restore");
            assert.match(name, /^[a-zA-Z0-9_-]+$/);

            if (restore) {
                exec(
                    "sh",
                    "-ec",
                    'test -d "/data/$1"; rm -rf /db/vaults; cp -a "/data/$1" /db/vaults',
                    "restore",
                    name
                );
            } else {
                exec(
                    "sh",
                    "-ec",
                    'test ! -e "/data/$1"; cp -a /db/vaults "/data/$1"',
                    "backup",
                    name
                );
            }

            if (powerProfile) {
                const copy = restore
                    ? 'rm -rf /tmp/vl-media && cp -a "/data/$1.media" /tmp/vl-media'
                    : 'cp -a /tmp/vl-media "/data/$1.media"';
                exec("sh", "-ec", copy, "media", name);
            }
        },

        async get(
            path: string,
            signal = AbortSignal.timeout(15_000)
        ): Promise<Response> {
            const res = await fetch(base + "/vaults/test" + path, {
                headers: { authorization: "Bearer " + token },
                signal
            });

            assert(res.ok, path + " HTTP " + res.status);
            return res;
        },

        memory(): Record<string, string> {
            // The probe runs OUTSIDE the measured cgroup. memory.peak includes
            // file cache, tmpfs, the keeper, and all server incarnations.
            const output = docker(
                "run",
                "--rm",
                "--network=none",
                "--pid=container:" + id,
                "--cgroupns=host",
                "--entrypoint=sh",
                image,
                "-ec",
                'cd "/sys/fs/cgroup$(sed -n \'s/^0:://p\' /proc/1/cgroup)"; for k in memory.peak memory.max memory.swap.max; do echo "$k $(cat "$k")"; done; cat memory.events'
            );

            return Object.fromEntries(
                output.split("\n").map((line) => line.split(" "))
            );
        },

        logs() {
            return exec("tail", "-50", "/tmp/server.log");
        },

        saveDatabase(destination: string) {
            // Freeze all SQLite threads, including a blocked fault gate, before
            // capturing the DB, shared memory and WAL as one crash image.
            let source = "/db/vaults";

            if (exhaustStorage) {
                // Docker cp can see the empty mount point instead of a private
                // tmpfs. Snapshot it from inside the service's mount namespace.
                source = "/tmp/vl-crash-database";
                exec(
                    "sh",
                    "-ec",
                    [
                        "p=$(cat /tmp/server.pid)",
                        'if kill -STOP "$p" 2>/dev/null; then',
                        `  trap 'kill -CONT "$p" 2>/dev/null || true' EXIT`,
                        '  while test -r "/proc/$p/status" && ! grep -q "^State:.*[TZ]" "/proc/$p/status"; do sleep 0.01; done',
                        "fi",
                        "cp -a /db/vaults /tmp/vl-crash-database"
                    ].join("\n")
                );
            }

            docker("pause", id);

            try {
                docker("cp", id + ":" + source, destination);

                if (powerProfile) {
                    docker(
                        "cp",
                        id + ":/tmp/vl-media",
                        destination + "-durable"
                    );
                }
            } finally {
                docker("unpause", id);
            }
        },

        close() {
            process.off("exit", cleanup);
            cleanup();
        }
    };

    try {
        // Give the service user ownership of both disposable test volumes.
        docker(
            "exec",
            "--user",
            "0",
            id,
            "chown",
            exec("id", "-u"),
            "/db",
            "/data"
        );

        if (powerProfile) {
            exec("mkdir", "/tmp/vl-media");
        }

        if (probeDir) {
            installProbe(id, probeDir);
            exec("mkdir", "/tmp/vl-fault");
        }

        const config = JSON.stringify({
            // These races deliberately hold one writer while the other PUTs stage.
            ...(observePreparation && {
                server: { max_concurrent_transfers: 3 }
            }),
            database: {
                databases_directory_path: "/db/vaults"
            },
            users: [{ name: "test", token, allowed_vaults: ["test"] }]
        });

        exec(
            "sh",
            "-ec",
            'mkdir /db/vaults; echo "$1" > /tmp/config.json',
            "config",
            config
        );

        await server.start();
        return server;
    } catch (error) {
        server.close();
        throw error;
    }
}

export type Sandbox = Awaited<ReturnType<typeof sandbox>>;

function docker(...args: string[]) {
    return execFileSync("docker", args, {
        encoding: "utf8",
        timeout: 60_000
    }).trim();
}
