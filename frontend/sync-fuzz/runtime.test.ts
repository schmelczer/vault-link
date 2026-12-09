import assert from "node:assert/strict";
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
                "frontend/sync-client/dist/sync-client.node.js",
            ),
            "exports.rebuilt = true;",
        );
        const load = (dir: string) =>
            createRequire(
                join(
                    dir,
                    "frontend/local-client-cli/src/client-persistence.ts",
                ),
            )("sync-client");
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
        readFileSync(join(original.directory, "manifest.json")),
    );
    const worker = join(copy.directory, "scripts/sync-fuzz/worker.ts");
    writeFileSync(worker, "// changed");
    assert.throws(
        () => snapshotRuntime(root, copy.directory),
        /runtime hash mismatch: scripts\/sync-fuzz\/worker.ts/,
    );
    const trace = join(
        original.directory,
        "scripts/sync-fuzz/corpus/first-writers.ts",
    );
    rmSync(trace);
    assert.throws(
        () => snapshotRuntime(root, original.directory),
        /missing or changed archived file: scripts\/sync-fuzz\/corpus\/first-writers.ts/,
    );
});
