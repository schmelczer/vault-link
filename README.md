

Docs
- [ ] support auth through a middleware through a trusted auth header which tells you the username
- [ ] don't say  Earlier builds also report API v6 but use a different upload format. , we haven't released any of the binaries yet ever. also don't say Back up existing vaults before switching.
- [ ]
- [ ] stop repeating Use the server and clients from the same API v6 revision.
- [ ] let's publish the dockerimage through forgejo and then add instructions for that instead of building docker locally
- [ ] Use notes as the vault name on each client.  -> choose a name
- [ ] instead of cd frontend
npm ci -w sync-client -w vaultlink-web
npm run build -w vaultlink-web
cd ../sync-server
cargo build --release --locked just show them a downlaod link, ensure it's always the latest
- [ ] Get main.js, manifest.json and styles.css from whoever runs your server. - lmao
- [ ] The default limit is 10 MB - make the default unlimited
- [ ] Sync a folder with the CLI - let's publish the cli and use npm commands
- [ ] read -rs VAULTLINK_TOKEN
export VAULTLINK_TOKEN - no
- [ ] remove - read -rs VAULTLINK_TOKEN
export VAULTLINK_TOKEN
- [ ] remove smol references
- [ ] Back up the server -> or use btrfs
- [ ] How a rename reaches another device - it's very good, let's do the same for conflicting content updates extending the existing table with a diagram, and cursors.
- [ ] delete Table columns and keys
- [ ] explain the state tag in the architecture section

Sync alg:
- [ ]  why do we need first_content_after?

UI:
- [ ] the settings are editable in the web-app but they're not actually editable
- [ ] the pause button takes a long time to actually succeed, what could we do to fix it?
- [ ] ![alt text](image-2.png) and ![alt text](image-3.png) have different style, fix it
- [ ] do we need a custom merge algorithm for yaml files?
- [ ] show the modification time for folders (as the max of the children) and also show the latest editor in the Files view


# VaultLink self-hosted Obsidian plugin for file syncing

[![Check](https://git.schmelczer.dev/andras/vault-link/badges/workflows/check.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=check.yml)
[![E2E tests](https://git.schmelczer.dev/andras/vault-link/badges/workflows/e2e.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=e2e.yml)
[![Docker images](https://git.schmelczer.dev/andras/vault-link/badges/workflows/publish-docker.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=publish-docker.yml)
[![Draft release](https://git.schmelczer.dev/andras/vault-link/badges/workflows/publish-plugin.yml/badge.svg)](https://git.schmelczer.dev/andras/vault-link/actions?workflow=publish-plugin.yml)

## Develop

### Set up Node.JS 25 with [nvm](https://github.com/nvm-sh/nvm)

- `curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash`
- `nvm install 25`
- `nvm use 25`
- Optionally, set the system-wide default: `nvm alias default 25`

### Set up Rust

- Install [`rustup`](https://rustup.rs): `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`
- Install [`wasm-pack`](https://rustwasm.github.io/wasm-pack/installer): `curl https://rustwasm.github.io/wasm-pack/installer/init.sh -sSf | sh`
- `cargo install cargo-insta`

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

To develop the Obsidian plugin, start the server and run the plugin watcher in a second terminal.

```sh
cd sync-server
cargo run config-e2e.yml
```

```sh
cd frontend
npm install
npm run dev
```

### Scripts

The frontend checks, docs build and release build share `scripts/utils/check-node.sh`. It checks that the Node.js major version matches `.nvmrc`.

#### Before pushing

Run `scripts/check.sh` for the same server, frontend and browser checks as CI. Pass `server`, `frontend` or `browser` to run one suite. Use `--fix` before the suite name to apply available lint and formatting fixes.

```sh
scripts/check.sh --fix
```

#### Update HTTP API TS bindings

```sh
scripts/update-api-types.sh
```

#### Build and test a release

On Linux, install the cross-compilers and QEMU packages listed in the [release workflow](./.forgejo/workflows/publish-plugin.yml). Then run the same build and smoke test as CI.

```sh
npm ci --prefix frontend
scripts/release/build.sh
scripts/release/smoke-test.sh
```

The build writes the Obsidian plugin, server binaries with the embedded web app, Linux ARM64 CLI with Node.js, and `SHA256SUMS` to `release/`. Pass Rust target triples to `build.sh` to limit which servers it builds.

The smoke test verifies the checksums and needs both Raspberry Pi targets. It starts the ARMv7 and ARM64 servers under QEMU, checks the API and embedded web files, then uses the packaged ARM64 CLI to upload a note.

#### Publish a new version

From a clean checkout, choose `patch`, `minor` or `major`. This command commits and pushes the version changes and tag. The tag triggers the draft release workflow.

```sh
scripts/release/bump-version.sh patch
```

#### Fuzz sync and crash recovery

Replay client and server failures, check user edits against an independent model, and enforce a 32 MB server memory budget with the [sync fault scenario runner](./frontend/sync-fuzz/README.md).

#### Measure CLI and server memory under load

The file-size test runs one release server and one CLI at a time. It checks SHA-256 digests and paths after a server restart, then repeats the check with a saved CLI checkpoint. The default cases cover empty files, 4 KiB, 16 MiB and 256 MiB plus one byte. `--conflicts` also tests divergent large text, two small edits with a large common ancestor, and a dense 16 KiB merge followed by a 96 MiB download in the same process.

For the CI check, use Python 3 and a Docker daemon with Linux cgroup v2. This runs both processes in **one** cgroup with swap disabled and a 120,000,000-byte limit. The test checks the kernel high-water mark against 128,000,000 bytes, leaving room for accounting overshoot. Any OOM event, missing counter, sync failure, timeout or content mismatch fails the run. The 1 GiB case needs several GiB of free disk for staging, the database, WAL and copies.

```sh
(cd frontend && npm ci && npm run build -w sync-client -w local-client-cli)
docker build -f sync-server/Dockerfile -t vaultlink-memory-server .
scripts/load-test.py --cgroup vaultlink-memory-server --conflicts --timeout 600 \
  1x0 1x4096 1x16777216 1x268435457 1x1073741824
```

For a native macOS or Linux check, build the CLI as above, then run the following commands. This samples combined RSS about every 20 ms and fails above the same 128 MB budget. Sampling can miss short peaks.

```sh
(cd frontend && npm run build -w vaultlink-web)
(cd sync-server && cargo build --locked --release)
scripts/load-test.py --conflicts
```

Each positional argument specifies a file count and bytes per file, e.g. `1x33554432`. The harness raises both file limits to fit the case and keeps the [default memory settings](./docs/guide/cli-client.md#running-the-server-and-cli-in-128-mb). File counts and concurrent clients can still increase memory usage.

#### Run E2E tests

With Node 25 and a Linux Docker engine with Buildx and cgroup v2, run one generated sync scenario per worker. The runner prints its artifact directory and seed range. Set `E2E_SEED` to repeat a run and `E2E_ITERATIONS` to choose the number of edit and fault rounds per scenario.

```sh
(cd frontend && npm ci --workspace sync-client --workspace local-client-cli)
E2E_WORKERS=8 scripts/e2e.sh
```

## Projects

- [Web app for notes and attachments](./frontend/web-app/README.md)
- [Sync server](./sync-server/README.md)
