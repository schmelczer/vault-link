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

#### Before pushing

Run `scripts/check.sh` for the same server, frontend and browser checks as CI. Pass `server`, `frontend` or `browser` to run one suite. Use `--fix` before the suite name to apply available lint and formatting fixes.

```sh
scripts/check.sh --fix
```

#### Update HTTP API TS bindings

```sh
scripts/update-api-types.sh
```

#### Publish new version

```sh
scripts/bump-version.sh patch
```

#### Fuzz sync and crash recovery

Replay client and server failures, check user edits against an independent model, and enforce a 32 MB server memory budget with the [sync fault scenario runner](./frontend/sync-fuzz/README.md).

#### Measure CLI and server memory under load

On macOS or Linux with Python 3, build the production CLI and release server from the same checkout, then run the suite.

```sh
(cd frontend && npm ci && npm run build -w vaultlink-web && npm run build -w local-client-cli)
(cd sync-server && cargo build --locked --release)
scripts/load-test.py
```

The defaults compare one 4 KiB file, one 16 MiB file, and 512 files of 4 KiB each. Each case uploads to a temporary server, downloads into an empty folder with a fresh CLI, and checks every filename and SHA-256 digest. To choose other loads, pass the file count and bytes per file, e.g. `scripts/load-test.py 1x33554432 2000x4096 --timeout 900`.

The script samples both processes together about every 20 ms and reports their highest combined resident set size (RSS). It exits nonzero if any sample exceeds 200 MB (200,000,000 bytes) or a sync fails verification or times out. Peaks between samples can be higher.

#### Run E2E tests

With Node 25 and a Linux Docker engine with Buildx and cgroup v2, run one generated sync scenario per worker. The runner prints its artifact directory and seed range. Set `E2E_SEED` to repeat a run and `E2E_ITERATIONS` to choose the number of edit and fault rounds per scenario.

```sh
(cd frontend && npm ci --workspace sync-client --workspace local-client-cli)
E2E_WORKERS=8 scripts/e2e.sh
```

## Projects

- [Web app for notes and attachments](./frontend/web-app/README.md)
- [Sync server](./sync-server/README.md)
