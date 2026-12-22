import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Use the production builder's libc and architecture; the release image itself
// and ordinary fuzz runs contain no hooks. Cache once per runner invocation.
let library: Buffer | undefined;

export function installProbe(container: string, dir: string) {
    if (!library && process.env.SYNC_FUZZ_PROBE) {
        library = readFileSync(process.env.SYNC_FUZZ_PROBE);
    }

    if (!library) {
        const from = readFileSync(
            new URL("../../sync-server/Dockerfile", import.meta.url),
            "utf8"
        ).match(/^FROM (?:--platform=\S+ )?(\S+) AS builder$/im);

        if (!from?.[1]) {
            throw Error("cannot identify sync-server builder image");
        }

        library = execFileSync(
            "docker",
            [
                "run",
                "--rm",
                "--network=none",
                "-i",
                "--entrypoint",
                "sh",
                from[1],
                "-ec",
                "cc -Wall -Wextra -Werror -shared -fPIC -O2 -pthread -x c - -o /tmp/probe.so; cat /tmp/probe.so"
            ],
            {
                input: readFileSync(
                    new URL("./sqlite-probe.c", import.meta.url)
                ),
                timeout: 120_000
            }
        );
    }

    const file = join(dir, "sqlite-probe.so");
    writeFileSync(file, library);
    execFileSync("docker", ["cp", file, container + ":/tmp/probe.so"]);
}
