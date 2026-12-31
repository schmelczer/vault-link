import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");

test("tag checks discover new versioned workspaces and skip unversioned ones", (t) => {
  const cwd = fixture(t);
  const run = (tag) =>
    spawnSync("bash", ["scripts/release/check-version.sh"], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REF_NAME: tag },
    });

  const valid = run("v1.2.3");
  const unstable = run("1.2.3-rc");

  writeFileSync(
    join(cwd, "frontend/other/package.json"),
    '{"version":"1.2.4"}',
  );

  const mismatch = run("1.2.3");

  assert.equal(valid.status, 0, valid.stderr);
  assert.notEqual(unstable.status, 0);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /other\/package.json does not match/);
});

test("the server includes ARMv7 and only supported platforms go into the CLI", () => {
  const server = shell(root, "docker_platforms server");
  const cli = shell(root, "docker_platforms CLI");

  assert.equal(
    server,
    "platforms=linux/amd64,linux/arm64,linux/arm/v7\nemulators=arm64,arm",
  );
  assert.equal(cli, "platforms=linux/amd64,linux/arm64\nemulators=arm64");
});

test("release targets keep stable public download names and support native builds", () => {
  const names = shell(
    root,
    'for target in "${release_targets[@]}" aarch64-apple-darwin; do server_filename "$target"; done',
  );

  assert.deepEqual(names.split("\n"), [
    "sync-server-linux-x86_64",
    "sync-server-linux-x86_64-musl",
    "sync-server-linux-aarch64",
    "sync-server-linux-armv7",
    "sync-server-windows-x86_64.exe",
    "sync-server-aarch64_apple_darwin",
  ]);
});

test("packaging assembles a web zip, CLI tarball and checked binaries without publishing", (t) => {
  const cwd = fixture(t);
  const release = join(cwd, "release");
  const verify = () => shell(cwd, "verify_release release");

  // Stand in for compilers only. Use the real release script, npm pack and zip.
  shell(
    cwd,
    `
    rustup() { :; }

    cargo() {
      local output="target/$5/release"

      mkdir -p "$output"
      echo "$5" > "$output/sync_server"
      echo "$5" > "$output/sync_server.exe"
    }

    export -f rustup cargo
    bash scripts/release/build.sh
  `,
  );

  verify();

  const checksums = readFileSync(join(release, "SHA256SUMS"), "utf8");
  const cli = readFileSync(join(release, "vault-link-cli.tgz"));
  const digest = createHash("sha256").update(cli).digest("hex");

  assert(checksums.split("\n").includes(digest + "  vault-link-cli.tgz"));
  assert.equal(
    execFileSync(
      "unzip",
      ["-p", join(release, "vaultlink-web.zip"), "index.html"],
      { encoding: "utf8" },
    ),
    "fixture",
  );
  assert.match(
    execFileSync("tar", ["-tzf", join(release, "vault-link-cli.tgz")], {
      encoding: "utf8",
    }),
    /package\/cli.js/,
  );
  assert.equal(
    readFileSync(
      join(release, "sync-server-windows-x86_64.exe"),
      "utf8",
    ).trim(),
    "x86_64-pc-windows-gnu",
  );

  const unexpected = join(release, ".unexpected");
  writeFileSync(unexpected, "extra");

  assert.throws(verify, /Unexpected release contents/);

  rmSync(unexpected);

  const binary = join(release, "sync-server-linux-aarch64");
  writeFileSync(binary, "changed");

  assert.throws(verify);

  rmSync(binary);
  symlinkSync("sync-server-linux-x86_64", binary);

  assert.throws(verify, /Missing or invalid release file/);
});

function shell(cwd, command) {
  return execFileSync(
    "bash",
    ["-euo", "pipefail", "-c", "source scripts/release/common.sh\n" + command],
    {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
      env: {
        ...process.env,
        CARGO_TARGET_DIR: "target",
        npm_config_offline: "true",
      },
    },
  ).trim();
}

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "vaultlink-release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  cpSync(join(root, "scripts"), join(cwd, "scripts"), { recursive: true });
  cpSync(join(root, ".nvmrc"), join(cwd, ".nvmrc"));

  const files = {
    "sync-server/Cargo.toml": 'version = "1.2.3"\n',
    "frontend/node_modules/.bin/webpack": "#!/bin/sh\nexit 1\n",
    "frontend/package.json": {
      private: true,
      workspaces: ["web-app", "other", "local-client-cli"],
    },
    "frontend/other/package.json": { name: "other", version: "1.2.3" },
    "frontend/local-client-cli/package.json": {
      name: "vault-link-cli",
      version: "1.2.3",
    },
    "frontend/local-client-cli/cli.js": "fixture",
    "frontend/web-app/package.json": {
      name: "web-app",
      scripts: { build: "mkdir -p dist && printf fixture > dist/index.html" },
    },
  };

  for (const [file, value] of Object.entries(files)) {
    mkdirSync(resolve(cwd, file, ".."), { recursive: true });
    writeFileSync(
      join(cwd, file),
      typeof value === "string" ? value : JSON.stringify(value),
      { mode: file.endsWith("webpack") ? 0o755 : 0o644 },
    );
  }

  return cwd;
}
