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
const driver = "frontend/sync-fuzz";
const matcher = driver + "/node_modules/minimatch/index.cjs";
const reconciler = driver + "/node_modules/reconcile-text/index.js";

interface Manifest {
    node: string;
    hashes: Record<string, string>;
}

export function snapshotRuntime(
    artifacts: string,
    source = project,
    variant?: (bundle: Buffer) => Buffer,
    target = client
) {
    const file = join(source, "manifest.json");
    const manifest: Manifest | undefined = existsSync(file)
        ? JSON.parse(readFileSync(file, "utf8"))
        : undefined;

    const archived = manifest?.hashes;

    if (manifest) {
        assert(archived, "Missing runtime manifest hashes");
        assert.equal(
            manifest.node,
            process.version,
            "replay requires the recorded Node version"
        );
    }

    const directory = mkdtempSync(join(artifacts, "runtime-"));
    const hashes: Record<string, string> = {};

    function save(name: string, data: Buffer | Uint8Array | string) {
        let hash = createHash("sha256").update(data).digest("hex");

        if (archived) {
            assert.equal(
                hash,
                archived[name],
                "runtime hash mismatch: " + name
            );
        }

        // Verify the control first. Apply the single change only in the
        // new archive, so later variants cannot pick up a different build.
        if (variant && name === target) {
            data = variant(Buffer.from(data));
            hash = createHash("sha256").update(data).digest("hex");
        }

        hashes[name] = hash;

        const filePath = join(directory, name);
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(filePath, data);
    }

    const copy = (name: string) => save(name, readFileSync(join(source, name)));

    if (archived) {
        for (const name of [
            client,
            adapters,
            cli + "/adapters.cjs",
            driver + "/worker.ts",
            driver + "/run.ts",
            matcher,
            reconciler,
            "frontend/node_modules/sync-client/index.js",
            "frontend/node_modules/sync-client/node.js"
        ]) {
            assert(archived[name], "Incomplete runtime archive: " + name);
        }

        for (const name of Object.keys(archived)) {
            assert(
                /^(?:frontend|sync-server)\/[a-z0-9._/-]+$/iu.test(name) &&
                    !name.split("/").includes(".."),
                "Invalid archive path"
            );

            if (!existsSync(join(source, name))) {
                throw new Error("missing or changed archived file: " + name);
            }

            copy(name);
        }
    } else {
        copy(client);

        for (const name of [
            adapters,
            "frontend/sync-client/package.json",
            cli + "/package.json",
            "sync-server/Dockerfile"
        ]) {
            copy(name);
        }

        // Keep the oracle, scheduler, generator, fault probe and replay entry point
        // alongside the worker. A later checkout can replay the archived driver.
        const driverRoot = join(source, driver);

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
        const matcherPackage = driver + "/node_modules/minimatch/package.json";
        const clientModule = "frontend/node_modules/sync-client/index.js";

        // Archived replays skip this branch and need no build tools.
        const requireFuzz = createRequire(join(driverRoot, "package.json"));
        const esbuild = requireFuzz("esbuild") as typeof import("esbuild");

        const adaptersBundle = esbuild.buildSync({
            stdin: {
                contents:
                    'export { VaultState } from "./vault-state"; export { nodeTransport } from "./http"; export { watchVault } from "./file-watcher";',
                resolveDir: join(source, cli, "src")
            },
            external: ["sync-client", "sync-client/node"],
            bundle: true,
            write: false,
            platform: "node",
            format: "cjs",
            target: "node26"
        });
        const [adapter] = adaptersBundle.outputFiles;
        assert(adapter, "missing CLI adapters");
        save(cli + "/adapters.cjs", adapter.contents);

        save(reconciler, readFileSync(requireFuzz.resolve("reconcile-text")));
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
            entryPoints: [requireFuzz.resolve("minimatch")],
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

    assert(!variant || hashes[target], "unknown mutation target " + target);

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
