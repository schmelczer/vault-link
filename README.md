# VaultLink — self-hosted file sync

|     |                                                                                                                                                          |     |     |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | --- |
|     | Incremental remote sync — Fetch only changes since the last checkpoint. Currently, one remote edit causes the server to return the entire document list. |     |     |
|     | Skip redundant downloads — Compare local and server content hashes before downloading identical files.                                                   |     |     |
|     | Resumable transfers — Resume interrupted large uploads and downloads from the last verified chunk.                                                       |     |     |

[![Check](https://git.schmelczer.dev/andras/vault-link/badges/workflows/check.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=check.yml)
[![E2E tests](https://git.schmelczer.dev/andras/vault-link/badges/workflows/e2e.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=e2e.yml)
[![Docker images](https://git.schmelczer.dev/andras/vault-link/badges/workflows/publish-docker.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=publish-docker.yml)
[![Release](https://git.schmelczer.dev/andras/vault-link/badges/workflows/publish-release.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=publish-release.yml)

## Install VaultLink

[Run the server with Docker Compose](./docs/guide/server-setup.md#start-with-docker) or download a [native binary](./docs/guide/server-setup.md#run-a-native-binary) for Linux or Windows. Both include the [web app](./docs/guide/web-app.md).

Open `http://127.0.0.1:3000/` and use the token under `users` in `config.yml` (`./data/config.yml` with Docker Compose).

To [sync a folder with the CLI](./docs/guide/cli-client.md), install the latest release with Node.js 26 or later.

```sh
npm install --global --registry=https://git.schmelczer.dev/api/packages/andras/npm/ vault-link-cli@latest
vaultlink --help
```

[Server downloads and checksum instructions](./docs/guide/server-setup.md#run-a-native-binary)

## Develop

Install [rustup](https://rustup.rs), [Node.js 26](https://nodejs.org/) and [mkcert](https://github.com/FiloSottile/mkcert). From the repository root, install dependencies for the frontend, documentation and server, then start the web app and sync server.

```sh
scripts/bootstrap.sh
scripts/dev.sh
```

Open `https://localhost:5173`. The [web development guide](./frontend/web-app/README.md#run-locally) covers certificates, development tokens and access from another device.

To run just the web app, use `npm run dev --prefix frontend`.

### Scripts

Run `scripts/bootstrap.sh` after checkout or when lockfiles change. It runs `npm ci` for the frontend and docs and `cargo fetch --locked` for the server. It replaces both dependency installations.

The scripts share `scripts/utils/prerequisites.sh`. Each command checks the tools it uses before starting. With nvm, run `nvm install && nvm use` in the repository root to match `.nvmrc`. Development uses mkcert for HTTPS. Docker campaigns need a running Docker daemon.

Run `npm run check` from `frontend` to type-check every workspace. The apps and their tests resolve the sync client from source. Only the integration tests and fault scenarios require its standalone bundles. The workspaces use TypeScript 7. The root TypeScript 6 package provides the compiler API for ESLint.

#### Before pushing

Install [ShellCheck](https://www.shellcheck.net/) (`brew install shellcheck` on macOS). Run `scripts/check-fast.sh` for workflow and shell checks, lint, formatting, dependency checks and script tests. Packaging tests use `zip`, `unzip`, `tar` and `sha256sum` in a temporary directory. They run offline and never publish.

Run `scripts/check.sh` for all three suites. To run one suite, use `scripts/check-server.sh`, `scripts/check-frontend.sh` or `scripts/check-browser.sh`. The fast, full, server and frontend checks accept `--fix` to apply lint and formatting fixes. Run `scripts/build-docs.sh` separately for [documentation checks](./docs/README.md).

```sh
scripts/check.sh --fix
```

The frontend check compares built packages with their declared entry points, checks workspace boundaries and runtime cycles with dependency-cruiser, and checks for unused files, dependencies and exports with Knip. Run `npm --prefix frontend run check:structure` for the dependency checks alone. Knip excludes the two fonts loaded by CSS and `concurrently`, which the browser test script runs.

The frontend check also runs ShellCheck, actionlint for Forgejo workflows and jscpd for duplicate blocks of at least 16 lines and 120 tokens in production sources and scripts. ESLint enforces the exported-function order in `frontend` and limits modified cyclomatic complexity to 30.

The browser suites run in parallel when at least two CPUs are available. Set `VAULTLINK_BROWSER_JOBS=1` to run them sequentially.

The [Check workflow](.forgejo/workflows/check.yml) also runs the sync client and CLI tests on the Forgejo `windows-11` runner. The recovery tests start a Windows server built from the same commit. To rerun these checks, dispatch **Check** on the branch you want to test.

#### Update HTTP API TS bindings

```sh
scripts/update-api-types.sh
```

#### Publish a new version

Set the repository Actions secret `PACKAGES_TOKEN` to a Forgejo personal access token from the package owner with `write:package` access. The [npm registry](https://forgejo.org/docs/latest/user/packages/npm/#forgejo-actions-example) and Docker registry use that secret. Release uploads use the automatic repository token.

From a clean checkout, choose `patch`, `minor` or `major`. This command commits and pushes the version changes and tag.

```sh
scripts/release/bump-version.sh patch
```

The bump script updates `sync-server/Cargo.toml`, then applies the new version to every workspace in `frontend/package.json` that declares a version.

`scripts/release/targets.sh` lists the server downloads, cross-compilers and Docker platforms shared by both workflows.

A manual release run in Forgejo builds the downloads and checks installation without publishing. A version tag triggers two workflows.

- The [Docker workflow](./.forgejo/workflows/publish-docker.yml) publishes `vault-link` and `vault-link-cli` with the version tag and verifies that `latest` points to each new image.
- The [release workflow](./.forgejo/workflows/publish-release.yml) checks the archives, installs the CLI with npm and tests uploads to both Raspberry Pi servers running under QEMU. It uploads the server binaries, `vaultlink-web.zip`, `vault-link-cli.tgz` and `SHA256SUMS`, publishes `vault-link-cli@latest` to Forgejo’s npm registry, then makes the release public. It downloads the files again to verify the public links.

#### Measure CLI and server memory under load

The file-size test runs one release server and one CLI at a time. It checks SHA-256 digests and paths after a server restart, then repeats the check with a saved CLI checkpoint. The default cases cover empty files, 4 KiB, 16 MiB and 256 MiB plus one byte. `--conflicts` also tests divergent large text, two small edits with a large common ancestor, and a dense 16 KiB merge followed by a 96 MiB download in the same process.

For the CI check, use Python 3 and a Docker daemon with Linux cgroup v2. This runs both processes in **one** cgroup with swap disabled and a 120,000,000-byte limit. The test checks the kernel high-water mark against 128,000,000 bytes, leaving room for accounting overshoot. Any OOM event, missing counter, sync failure, timeout or content mismatch fails the run. The 1 GiB case needs several GiB of free disk for staging, the database, WAL and copies.

With the [npm CLI](./docs/guide/cli-client.md#install-with-npm) installed, run the test against the latest server image.

```sh
export VAULTLINK_TEST_CLI="$(command -v vaultlink)"
docker pull git.schmelczer.dev/andras/vault-link:latest
scripts/load-test.py --cgroup git.schmelczer.dev/andras/vault-link:latest --conflicts --timeout 600 \
  1x0 1x4096 1x16777216 1x268435457 1x1073741824
```

For a native Linux check, keep `VAULTLINK_TEST_CLI` set and point `VAULTLINK_TEST_SERVER` at your [downloaded executable](./docs/guide/server-setup.md#run-a-native-binary). This samples combined RSS about every 20 ms and fails above the same 128 MB budget. Sampling can miss short peaks.

```sh
VAULTLINK_TEST_SERVER="$HOME/Downloads/sync-server-linux-x86_64" scripts/load-test.py --conflicts
```

Each positional argument specifies a file count and bytes per file, e.g. `1x33554432`. The harness sets both file limits to fit the case and opts into the [small Node heap](./docs/guide/cli-client.md#running-the-server-and-cli-in-128-mb). The CLI normally uses Node's default heap. File counts and concurrent clients can increase memory usage.

#### Run E2E tests and replay sync failures

The [E2E workflow](./.forgejo/workflows/e2e.yml) checks memory use, replays known failures, exercises race schedules and runs one generated scenario per worker. Nightly runs also sweep crash boundaries and generate new cases for eight hours. The [sync fault scenario runner](./frontend/sync-fuzz/README.md) explains how to replay a failure from the `e2e-logs` artifact.

With Node 26 and a Linux Docker engine with Buildx and cgroup v2, run the generated scenarios locally. Set `E2E_SEED` to repeat a run, `E2E_ITERATIONS` to choose the number of rounds per case or `E2E_DURATION_SECONDS=28800` for the nightly duration. Each worker finishes its last case before exiting.

```sh
npm ci --prefix frontend -w sync-client -w local-client-cli -w sync-fuzz
export SYNC_FUZZ_IMAGE=git.schmelczer.dev/andras/vault-link:latest
docker pull "$SYNC_FUZZ_IMAGE"
E2E_WORKERS=8 node scripts/e2e-runner.mjs
```

## Projects

- [Web app](./frontend/web-app/README.md)
- [CLI](./frontend/local-client-cli/README.md)
- [Shared sync client](./frontend/sync-client/README.md)
- [Sync server](./sync-server/README.md)
- [Sync fault scenarios](./frontend/sync-fuzz/README.md)
