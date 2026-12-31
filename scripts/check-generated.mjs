import assert from "node:assert/strict";
import { globSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import client from "../frontend/sync-client/package.json" with { type: "json" };
import cli from "../frontend/local-client-cli/package.json" with { type: "json" };

const frontend = join(import.meta.dirname, "../frontend");
const declarations = globSync("{src,node}/**/*.ts", {
  cwd: join(frontend, "sync-client"),
}).map((file) => join("types", file.replace(/\.ts$/, ".d.ts")));

// Compare with the public entry points so a renamed bundle cannot ship twice.
const bundles = Object.values(client.exports)
  .filter((entry) => typeof entry === "object")
  .flatMap((entry) => Object.values(entry))
  .filter((file) => file.endsWith(".js"))
  .map((file) => file.replace(/^\.\/dist\//, ""));

check("sync-client", [...declarations, ...bundles]);
check("local-client-cli", [cli.bin.vaultlink.replace(/^\.\/dist\//, "")]);
check("obsidian-plugin", ["main.js", "manifest.json", "styles.css"]);

assert.deepEqual(
  readFileSync(join(frontend, "obsidian-plugin/dist/manifest.json")),
  readFileSync(join(frontend, "../manifest.json")),
  "The packaged plugin must use the root BRAT manifest",
);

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
