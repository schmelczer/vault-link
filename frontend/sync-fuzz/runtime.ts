import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    writeFileSync
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const project = fileURLToPath(new URL("../../", import.meta.url));
const client = "frontend/sync-client/dist/sync-client.node.js";
const cli = "frontend/local-client-cli";
const adapters = "frontend/sync-client/dist/node.js";

// Replay scripts and manifest hashes use this path inside runtime archives.
const driver = "scripts/sync-fuzz";
const matcher = "frontend/sync-client/node_modules/minimatch/index.cjs";
const reconciler = "frontend/sync-client/node_modules/reconcile-text/index.js";

interface Manifest {
    node: string;
    hashes: Record<string, string>;
}

export function snapshotRuntime(artifacts: string, source = project) {
    const file = join(source, "manifest.json");
    const manifest: Manifest | undefined = existsSync(file)
        ? JSON.parse(readFileSync(file, "utf8"))
        : undefined;

    // The repository's plugin manifest has no runtime hashes.
    const archived = manifest?.hashes;

    if (archived) {
        assert.equal(
            manifest.node,
            process.version,
            "replay requires the recorded Node version"
        );
    }

    const directory = mkdtempSync(join(artifacts, "runtime-"));
    const hashes: Record<string, string> = {};

    function save(name: string, data: Buffer | Uint8Array | string) {
        hashes[name] = createHash("sha256").update(data).digest("hex");

        if (archived) {
            assert.equal(
                hashes[name],
                archived[name],
                "runtime hash mismatch: " + name
            );
        }

        const target = join(directory, name);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, data);
    }

    const copy = (name: string) => save(name, readFileSync(join(source, name)));

    // Older archives include their own driver and separately built adapters.
    // Replay exactly the files recorded by that driver.
    if (archived) {
        assert(
            archived[client] && archived[driver + "/worker.ts"],
            "Incomplete runtime archive"
        );

        for (const name of Object.keys(archived)) {
            assert(
                /^(?:frontend|scripts|sync-server)\/[a-z0-9._/-]+$/iu.test(
                    name
                ) && !name.split("/").includes(".."),
                "Invalid archive path"
            );

            if (!existsSync(join(source, name))) {
                throw new Error("missing or changed archived file: " + name);
            }

            copy(name);
        }
    } else {
        for (const name of [
            client,
            adapters,
            "frontend/sync-client/package.json",
            cli + "/package.json",
            "sync-server/Dockerfile"
        ]) {
            copy(name);
        }

        // Keep the oracle, scheduler, generator, fault probe and replay entry point
        // alongside the worker. A later checkout can replay the archived driver.
        const driverRoot = join(source, "frontend/sync-fuzz");

        for (const folder of ["", "/corpus", "/witnesses"]) {
            for (const entry of readdirSync(join(driverRoot, folder))) {
                if (
                    !/\.(?:ts|c|json)$/.test(entry) ||
                    entry.endsWith(".test.ts")
                ) {
                    continue;
                }

                const name = driver + folder + "/" + entry;
                save(name, readFileSync(join(driverRoot, folder, entry)));
            }
        }

        // Replays need only Node and Docker. Always use the original dependencies.
        const matcherPackage =
            "frontend/sync-client/node_modules/minimatch/package.json";
        const clientModule = "frontend/node_modules/sync-client/index.js";

        const requireCli = createRequire(join(source, cli, "package.json"));
        const esbuild = requireCli(
            "esbuild"
        ) as typeof import("../../frontend/node_modules/esbuild/lib/main");
        const requireClient = createRequire(
            join(source, "frontend/sync-client/package.json")
        );

        save(reconciler, readFileSync(requireClient.resolve("reconcile-text")));
        save(matcherPackage, JSON.stringify({ main: "index.cjs" }));

        save(
            clientModule,
            'module.exports = require("../../sync-client/dist/sync-client.node.js");\n'
        );

        save(
            "frontend/node_modules/sync-client/node.js",
            'module.exports = require("../../sync-client/dist/node.js");\n'
        );

        const built = esbuild.buildSync({
            entryPoints: [requireClient.resolve("minimatch")],
            bundle: true,
            write: false,
            platform: "node",
            format: "cjs",
            target: "node26"
        });

        const [output] = built.outputFiles;
        assert(output, "esbuild produced no output");
        save(matcher, output.contents);
    }

    writeFileSync(
        join(directory, "manifest.json"),
        JSON.stringify({ node: process.version, hashes }, null, 2)
    );

    return {
        directory,
        worker: pathToFileURL(join(directory, driver, "worker.ts")),
        clientBundleSha256: hashes[client]
    };
}
