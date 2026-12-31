import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { snapshotRuntime } from "./runtime.ts";

test("restarted workers and their CLI adapters resolve the archived client after a rebuild", () => {
    const scratch = mkdtempSync(join(tmpdir(), "vl-runtime-test-"));

    try {
        const original = snapshotRuntime(scratch);
        const replay = snapshotRuntime(scratch, original.directory);

        assert.equal(original.clientBundleSha256, replay.clientBundleSha256);

        writeFileSync(
            join(
                original.directory,
                "frontend/sync-client/dist/sync-client.node.js"
            ),
            "exports.rebuilt = true;"
        );

        const load = (dir: string) =>
            createRequire(join(dir, "frontend/sync-client/dist/node.js"))(
                "sync-client"
            );

        assert.equal(load(original.directory).rebuilt, true);
        assert.equal(typeof load(replay.directory).SyncClient, "function");
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
});

test("a replay archive pins the driver, adapters, and corpus, and rejects changed or missing files", (t) => {
    const root = mkdtempSync(join(tmpdir(), "vault-link-runtime-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const original = snapshotRuntime(root);
    const copy = snapshotRuntime(root, original.directory);

    assert.deepEqual(
        readFileSync(join(copy.directory, "manifest.json")),
        readFileSync(join(original.directory, "manifest.json"))
    );

    const worker = join(copy.directory, "frontend/sync-fuzz/worker.ts");
    writeFileSync(worker, "// changed");

    assert.throws(
        () => snapshotRuntime(root, copy.directory),
        /runtime hash mismatch: frontend\/sync-fuzz\/worker.ts/
    );

    const trace = join(
        original.directory,
        "frontend/sync-fuzz/corpus/first-writers.ts"
    );
    rmSync(trace);

    assert.throws(
        () => snapshotRuntime(root, original.directory),
        /missing or changed archived file: frontend\/sync-fuzz\/corpus\/first-writers.ts/
    );
});

test("a mutation forks the exact control and only changes the selected file", (t) => {
    const root = mkdtempSync(join(tmpdir(), "vault-link-control-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const control = snapshotRuntime(root);
    const target = "frontend/sync-fuzz/worker.ts";
    const hashes = (directory: string): Record<string, string> =>
        JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"))
            .hashes;

    const variant = snapshotRuntime(
        root,
        control.directory,
        (source) => Buffer.concat([source, Buffer.from("\n// variant\n")]),
        target
    );
    const original = hashes(control.directory);
    const modified = hashes(variant.directory);

    assert.deepEqual(
        Object.keys(modified).filter(
            (file) => modified[file] !== original[file]
        ),
        [target]
    );
    assert.deepEqual(
        hashes(snapshotRuntime(root, variant.directory).directory),
        modified
    );

    writeFileSync(join(control.directory, target), "changed");
    assert.throws(
        () =>
            snapshotRuntime(root, control.directory, (input) => input, target),
        /runtime hash mismatch/
    );
});

test("a replay requires the current worker and adapter layout", (t) => {
    const root = mkdtempSync(join(tmpdir(), "vault-link-runtime-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { directory } = snapshotRuntime(root);
    const path = join(directory, "manifest.json");
    const manifest: { hashes: Record<string, string> } = JSON.parse(
        readFileSync(path, "utf8")
    );

    delete manifest.hashes["frontend/local-client-cli/adapters.cjs"];
    writeFileSync(path, JSON.stringify(manifest));

    assert.throws(
        () => snapshotRuntime(root, directory),
        /Incomplete runtime archive/
    );
});

test("an archived runner starts without workspace dependencies or build tools", (t) => {
    const root = mkdtempSync(join(tmpdir(), "vault-link-archive-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const { directory } = snapshotRuntime(root);

    execFileSync(
        process.execPath,
        [
            "--input-type=module",
            "--eval",
            `
                import assert from "node:assert/strict";
                import { writeFileSync } from "node:fs";
                import "./execute.ts";
                import "./worker.ts";
                import "../../frontend/local-client-cli/adapters.cjs";
                import { readCheckpoint } from "./checkpoint.ts";

                const snapshot = { settings: { vaultName: "test" } };
                writeFileSync("client.json", JSON.stringify(snapshot));

                const restored = await readCheckpoint("client.json", false);

                assert.deepEqual(restored, snapshot);
            `
        ],
        {
            cwd: join(directory, "frontend/sync-fuzz"),
            timeout: 10_000
        }
    );
});
