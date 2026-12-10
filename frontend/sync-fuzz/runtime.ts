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
const adapters = ["node-filesystem", "client-persistence"];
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
        if (archived?.[name]) {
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
    const copy = (name: string, root = source) =>
        save(name, readFileSync(join(root, name)));
    const legacyAdapters = Boolean(archived?.[cli + "/src/node-filesystem.ts"]);
    const adapterDir = legacyAdapters
        ? cli + "/src"
        : "frontend/sync-client/node";
    const stagingSource = adapterDir + "/file-staging.ts";
    for (const name of [
        client,
        "frontend/sync-client/package.json",
        cli + "/package.json",
        ...adapters.map((a) => adapterDir + "/" + a + ".ts"),
        ...(legacyAdapters ? [] : [adapterDir + "/fs-utils.ts"]),
        ...(!archived || archived[stagingSource] ? [stagingSource] : [])
    ]) {
        copy(name);
    }

    // Keep the oracle, scheduler, generator, fault probe and replay entry point
    // alongside the worker. A later checkout can replay the archived driver.
    const archivedDriver = archived?.[driver + "/run.ts"];
    const driverRoot = archivedDriver
        ? join(source, driver)
        : dirname(fileURLToPath(import.meta.url));
    for (const folder of ["", "/corpus", "/witnesses"]) {
        for (const entry of readdirSync(join(driverRoot, folder))) {
            if (!/\.(?:ts|c|json)$/.test(entry) || entry.endsWith(".test.ts")) {
                continue;
            }
            const name = driver + folder + "/" + entry;
            if (archived?.[name]) {
                copy(name);
            } else {
                save(name, readFileSync(join(driverRoot, folder, entry)));
            }
        }
    }
    copy("sync-server/Dockerfile", archivedDriver ? source : project);

    if (archived?.[reconciler]) {
        copy(reconciler);
    } else if (!archivedDriver) {
        const resolve = createRequire(
            join(project, "frontend/sync-client/package.json")
        ).resolve;
        save(reconciler, readFileSync(resolve("reconcile-text")));
    }

    // Bundle the JS-only oracle dependency and compile the two CLI adapters
    // once. Fresh replays need Node and Docker, including on another checkout.
    const compiled = [
        matcher,
        ...adapters.map((a) => adapterDir + "/" + a + ".cjs")
    ];
    if (archived?.[matcher]) {
        for (const name of compiled) {
            copy(name);
        }
    } else {
        const requireCli = createRequire(join(project, cli, "package.json"));
        const esbuild = requireCli(
            "esbuild"
        ) as typeof import("../../frontend/node_modules/esbuild/lib/main");
        const requireClient = createRequire(
            join(project, "frontend/sync-client/package.json")
        );
        function bundle(entry: string, target: string) {
            const built = esbuild.buildSync({
                entryPoints: [entry],
                bundle: true,
                write: false,
                platform: "node",
                format: "cjs",
                target: "node25",
                external: ["sync-client"]
            });
            save(target, built.outputFiles[0].contents);
        }
        bundle(requireClient.resolve("minimatch"), matcher);
        for (const name of adapters) {
            bundle(
                join(source, adapterDir, name + ".ts"),
                adapterDir + "/" + name + ".cjs"
            );
        }
    }
    // Older archived workers request a TS loader and then require the original
    // adapter paths. Bind those two paths to their archived compiled modules.
    const legacyLoader = cli + "/legacy-adapters.cjs";
    if (archived?.[legacyLoader]) {
        copy(legacyLoader);
    } else if (archived && !archivedDriver) {
        save(
            legacyLoader,
            adapters
                .map((name) => {
                    const base = "./src/" + name;
                    return `require("${base}.cjs");
require.cache[require.resolve("${base}.ts")] = require.cache[require.resolve("${base}.cjs")];`;
                })
                .join("\n")
        );
    }
    save(
        "frontend/sync-client/node_modules/minimatch/package.json",
        JSON.stringify({ main: "index.cjs" })
    );
    if (legacyAdapters) {
        save(
            cli + "/node_modules/sync-client/index.js",
            'module.exports = require("../../../sync-client/dist/sync-client.node.js");\n'
        );
    } else {
        save(
            "frontend/node_modules/sync-client/index.js",
            'module.exports = require("../../sync-client/dist/sync-client.node.js");\n'
        );
    }
    for (const name of Object.keys(archived ?? {})) {
        assert.equal(
            hashes[name],
            archived![name],
            "missing or changed archived file: " + name
        );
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
