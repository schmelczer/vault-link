# VaultLink self-hosted Obsidian plugin for file syncing

[![Check](https://git.schmelczer.dev/andras/vault-link/badges/workflows/check.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=check.yml)
[![E2E tests](https://git.schmelczer.dev/andras/vault-link/badges/workflows/e2e.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=e2e.yml)
[![Docker images](https://git.schmelczer.dev/andras/vault-link/badges/workflows/publish-docker.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=publish-docker.yml)
[![Release](https://git.schmelczer.dev/andras/vault-link/badges/workflows/publish-plugin.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=publish-plugin.yml)

## Install VaultLink

[Run the server](./docs/guide/server-setup.md) with Docker or download a [native binary](./docs/guide/server-setup.md#run-a-native-binary) for Linux or Windows. Both include the [web app](./docs/guide/web-app.md).

```sh
docker pull git.schmelczer.dev/andras/vault-link:latest
docker run -d --name vaultlink --restart unless-stopped \
  -p 127.0.0.1:3000:3000 -v vaultlink-data:/data \
  git.schmelczer.dev/andras/vault-link:latest
docker exec vaultlink cat /data/config.yml
```

Open `http://127.0.0.1:3000/` and use the token under `users`. To connect Obsidian, extract the [latest plugin ZIP](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/vault-link.zip) into `.obsidian/plugins/vault-link/` in your vault and [enable VaultLink](./docs/guide/obsidian-plugin.md).

To [sync a folder with the CLI](./docs/guide/cli-client.md), install the latest release with Node.js 26 or later.

```sh
npm install --global --registry=https://git.schmelczer.dev/api/packages/andras/npm/ vault-link-cli@latest
vaultlink --help
```

[All downloads and checksums on Forgejo](https://git.schmelczer.dev/andras/vault-link/releases/latest)

## Develop

### Set up Node.js 26 with [nvm](https://github.com/nvm-sh/nvm)

- `curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash`
- `nvm install 26`
- `nvm use 26`
- Optionally, set the system-wide default: `nvm alias default 26`

### Set up Rust

- Install [`rustup`](https://rustup.rs): `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`

### Install Obsidian on Linux

```sh
apt install flatpak
flatpak remote-add --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak install flathub md.obsidian.Obsidian
flatpak run md.obsidian.Obsidian
```

#### Run in development mode

Install mkcert (`brew install mkcert` on macOS). From the repository root, start the web app and sync server together.

```sh
npm ci --prefix frontend
scripts/dev.sh
```

Open `https://localhost:5173` on this computer or the HTTPS **On Your Network** address printed by webpack on another device on the same Wi-Fi. Each device needs to trust the development certificate authority once. [Device setup](./frontend/web-app/README.md#trust-the-development-certificate)

In **Workspace settings**, use the app's HTTPS address as the server URL, vault `default`, and a development token from `sync-server/config-e2e.yml`. To choose a different HTTPS port, use `scripts/dev.sh --port 5174`. Press Ctrl+C to stop both services.

To develop the Obsidian plugin, [start a server](./docs/guide/server-setup.md) and run the plugin watcher from the repository root.

```sh
npm ci --prefix frontend
npm run dev --prefix frontend
```

### Scripts

The frontend checks, docs build and release build share `scripts/utils/check-node.sh`. It checks that the Node.js major version matches `.nvmrc`.

Use `npm run check --workspaces --if-present` and `npm run check:fuzz` from `frontend` after building. The workspaces use TypeScript 7. The root TypeScript 6 package provides the compiler API for ESLint.

#### Before pushing

Run `scripts/check.sh` for all three suites. To run one suite, use `scripts/check-server.sh`, `scripts/check-frontend.sh` or `scripts/check-browser.sh`. The full, server and frontend checks accept `--fix` to apply lint and formatting fixes.

```sh
scripts/check.sh --fix
```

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

A version tag triggers two workflows.

- The [Docker workflow](./.forgejo/workflows/publish-docker.yml) publishes `vault-link` and `vault-link-cli` with the version tag and verifies that `latest` points to each new image.
- The [release workflow](./.forgejo/workflows/publish-plugin.yml) checks the archives, installs the npm package and tests both Raspberry Pi servers under QEMU. It uploads the server binaries, plugin, web app, CLI packages and `SHA256SUMS`, publishes `vault-link-cli@latest` to Forgejo’s npm registry, then makes the release public. It downloads the files again to verify the public links.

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

Each positional argument specifies a file count and bytes per file, e.g. `1x33554432`. The harness sets both file limits to fit the case and keeps the [default memory settings](./docs/guide/cli-client.md#running-the-server-and-cli-in-128-mb). File counts and concurrent clients can still increase memory usage.

#### Run E2E tests and replay sync failures

The [E2E workflow](./.forgejo/workflows/e2e.yml) checks memory use, replays known failures, exercises race schedules and runs one generated scenario per worker. Nightly runs also sweep crash boundaries and generate new cases for eight hours. The [sync fault scenario runner](./frontend/sync-fuzz/README.md) explains how to replay a failure from the `e2e-logs` artifact.

With Node 26 and a Linux Docker engine with Buildx and cgroup v2, run the generated scenarios locally. Set `E2E_SEED` to repeat a run, `E2E_ITERATIONS` to choose the number of rounds per case or `E2E_DURATION_SECONDS=28800` for the nightly duration. Each worker finishes its last case before exiting.

```sh
scripts/install-frontend.sh --workspace sync-client --workspace local-client-cli
export SYNC_FUZZ_IMAGE=git.schmelczer.dev/andras/vault-link:latest
docker pull "$SYNC_FUZZ_IMAGE"
E2E_WORKERS=8 scripts/e2e.sh
```

## Projects

- [Web app for notes and attachments](./frontend/web-app/README.md)
- [Sync server](./sync-server/README.md)

## Backlog

Docs

- [ ] support auth through a middleware through a trusted auth header which tells you the username

UI

- [ ] the pause button takes a long time to actually succeed, what could we do to fix it?
- [ ] do we need a custom merge algorithm for yaml files?
