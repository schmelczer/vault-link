import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import cli from "../frontend/local-client-cli/package.json" with { type: "json" };

const frontend = join(import.meta.dirname, "../frontend");
check("sync-client", ["replay.cjs"]);
check("local-client-cli", [cli.bin.vaultlink.replace(/^\.\/dist\//, "")]);

function check(workspace, expected) {
  const directory = join(frontend, workspace, "dist");
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)));

  assert.deepEqual(
    files.sort(),
    expected.sort(),
    workspace + " has missing or obsolete build outputs",
  );
}
