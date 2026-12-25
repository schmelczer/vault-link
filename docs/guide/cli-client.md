# Sync a folder with the CLI

Run the CLI on a machine where you want a local copy of the vault. It watches the folder while you work in any editor. Use a separate folder if the Obsidian plugin is already syncing on this machine.

## Install with npm

With Node.js 26 or later, install the latest CLI from the Forgejo npm registry. Run the same command to update it.

```sh
npm install --global --registry=https://git.schmelczer.dev/api/packages/andras/npm/ vault-link-cli@latest
vaultlink --version
```

For an offline install, download [vault-link-cli.tgz](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/vault-link-cli.tgz), then run `npm install --global ./vault-link-cli.tgz` in the download directory.

You can also [run the Docker image](#run-the-cli-with-docker) or [download the Linux ARM64 package](#install-the-linux-arm64-package). Both include Node.js.

## Connect the folder

Set `VAULTLINK_TOKEN` to your server access token. To keep it out of shell history, use a [private YAML file](#run-with-a-yaml-config) instead.

```sh
export VAULTLINK_TOKEN='replace-with-your-access-token'
```

For `--vault-name`, choose a name for a new vault or use the name of an existing vault. The examples use `notes`. The local folder can have a different name.

To join an existing remote vault, choose a new or empty local folder. A different attachment at the same path can be replaced on first sync. This example connects to a server on the same machine. For another host, use its HTTPS URL.

```sh
vaultlink \
  --local-path "$HOME/notes" \
  --remote-uri http://127.0.0.1:3000 \
  --vault-name notes \
  --ignore-pattern '.trash/**' '**/.DS_Store'
```

The CLI creates the folder if needed and syncs in both directions. Keep it running to receive updates. Press Ctrl+C to stop it. To check the connection, save a note here and open it on another connected device.

## Running the server and CLI in 128 MB

The default server allows one upload or download at a time across all vaults and uses up to two SQLite connections per vault. On Linux and macOS the CLI starts Node with `--max-old-space-size=16 --max-semi-space-size=1` automatically. On platforms without `process.execve`, pass those options to Node at startup.

The CLI and server have no file size limit by default. To remove a saved upload limit, delete `server.max_body_size_mb` from the server's `config.yml` and restart the server.

Both processes stream files and stage writes on disk. Allow several times the file size in free space for staging, SQLite history and the write-ahead log. Check proxy request sizes and timeouts. If any input to a three-way text merge exceeds 16 KiB, the client saves concurrent edits as separate files.

The heap settings limit only part of the CLI's memory. To enforce a budget, run both processes in a shared Linux cgroup with swap disabled. The file-size test runs one server and one CLI with one vault, sets a 120,000,000-byte cgroup limit and checks the peak against 128,000,000 bytes. Many files or multiple clients can require more memory.

## Run with a YAML config

Save `client.yaml` in the client service directory, outside the folder being synced. Restrict read access if it contains a token. Use a new or empty `files/` directory when joining an existing vault.

```yaml
local_path: files
remote_uri: http://127.0.0.1:3000
vault_name: notes
token: "replace-with-your-access-token"
ignore_patterns: [".trash/**", "**/.DS_Store"]
websocket_retry_interval_ms: 3500
log_level: INFO
quiet: true
health_port: 8374
```

Start the client and run the probe from another terminal once the client connects.

```sh
vaultlink --config client.yaml
```

```sh
vaultlink healthcheck --config client.yaml
```

You can also select the YAML file with `VAULTLINK_CONFIG`. Command-line options override environment variables, and environment variables override YAML. You can omit `token` from the file and supply `VAULTLINK_TOKEN` instead. A relative `local_path` in YAML resolves beside the config file. Paths supplied on the command line or in the environment resolve from the working directory.

## Choose what to sync

The CLI stores sync state in `.vaultlink/state.sqlite` and holds one writer lock per local vault. The CLI excludes Git, Obsidian and VaultLink metadata directories throughout the vault and protects symlinks and special files. Quote each glob so the shell passes it through unchanged.

To skip large files, set a limit in MiB with `--max-file-size-mb`, `VAULTLINK_MAX_FILE_SIZE_MB` or `max_file_size_mb` in YAML. Omit all three for unlimited file sizes on the client. Use `--help` to see all options.

## Run the CLI with Docker

Set `VAULTLINK_TOKEN` on the host, then pull the latest CLI image and run it with a writable vault volume. Replace the example URL with an address the container can reach.

```sh
docker pull git.schmelczer.dev/andras/vault-link-cli:latest
docker run --rm -v vaultlink-notes:/vault -e VAULTLINK_TOKEN \
  -e VAULTLINK_REMOTE_URI=https://sync.example.com \
  -e VAULTLINK_VAULT_NAME=notes \
  git.schmelczer.dev/andras/vault-link-cli:latest
```

The container runs as UID 1000 by default. For a Linux bind mount, use `--user "$(id -u):$(id -g)"` to create downloaded files as the directory owner.

## Install the Linux ARM64 package

On 64-bit Raspberry Pi OS, download the latest [CLI archive](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/local-client-cli-linux-aarch64.tar.gz) and [SHA256SUMS](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/SHA256SUMS) from Forgejo into the same directory. Verify the archive before extracting it.

```sh
sha256sum --check --ignore-missing SHA256SUMS
mkdir -p local-client-cli
tar -xzf local-client-cli-linux-aarch64.tar.gz -C local-client-cli
cd local-client-cli
./node cli.js --version
```

From this directory, use `./node cli.js` in place of `vaultlink` in the examples above, including the health check.

If the runtime reports a missing `libatomic.so.1` on Raspberry Pi OS, install it with `sudo apt install libatomic1`.
