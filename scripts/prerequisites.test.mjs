import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");

test("prerequisite checks report missing tools together and only probe requested services", () => {
  const probe = `
    source scripts/utils/prerequisites.sh

    node() { echo 0.0.0; }

    docker() { return 1; }

    require_tools "$@"
  `;

  const check = (...tools) =>
    spawnSync(
      "bash",
      ["-euo", "pipefail", "-c", probe, "prerequisites", ...tools],
      { cwd: root, encoding: "utf8" },
    );

  const local = check("git");
  const missing = check("node", "docker", "vaultlink-no-such-tool");

  assert.equal(local.status, 0, local.stderr);
  assert.equal(local.stderr, "");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Expected Node\.js \d+\.x, found 0\.0\.0/);
  assert.match(missing.stderr, /Start Docker/);
  assert.match(missing.stderr, /Missing prerequisite: vaultlink-no-such-tool/);
});

test("check commands reject unexpected flags before starting a suite", () => {
  for (const script of [
    "check",
    "check-fast",
    "check-server",
    "check-frontend",
  ]) {
    const result = spawnSync(
      "bash",
      ["scripts/" + script + ".sh", "--fix", "--unexpected"],
      { cwd: root, encoding: "utf8" },
    );

    assert.equal(result.status, 2, script);
    assert.match(result.stderr, /Usage: .+ \[--fix\]/);
  }
});
