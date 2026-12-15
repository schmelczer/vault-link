# Sync a folder with the CLI

Run the CLI on a machine where you want a local copy of the vault. It watches the folder while you work in any editor. Use a separate folder if the Obsidian plugin is already syncing on this machine.

## Install the Linux ARM64 release

On 64-bit Raspberry Pi OS, download `local-client-cli-linux-aarch64.tar.gz` and `SHA256SUMS` from the same VaultLink release as the server. If this host will run both services, also download `sync-server-linux-aarch64` into the same directory. Verify the downloaded files before extracting the client into its service directory.

```sh
sha256sum --check --ignore-missing SHA256SUMS
mkdir -p local-client-cli
tar -xzf local-client-cli-linux-aarch64.tar.gz -C local-client-cli
cd local-client-cli
./node cli.js --version
```

The archive includes a Linux ARM64 Node runtime and the CLI with its built-in HTTP health probe. Use `./node` for both commands. For other platforms, build the client from source.

## Build the client

Use Node.js 25 and the same VaultLink checkout as the server. From the repository root, run these commands. [Get the matching source](./server-setup#start-with-docker)

```sh
cd frontend
npm ci
npm run build -w sync-client -w local-client-cli
```

## Connect the folder

From `frontend/`, read your access token into the environment. In Bash or Zsh, run the first line, paste the token and press Enter.

```sh
read -rs VAULTLINK_TOKEN
export VAULTLINK_TOKEN
```

To join an existing remote vault, choose a new or empty local folder. A different attachment at the same path can be replaced on first sync. This example connects to a server on the same machine. For another host, use its HTTPS URL.

```sh
node local-client-cli/dist/cli.js \
  --local-path "$HOME/notes" \
  --remote-uri http://127.0.0.1:3000 \
  --vault-name notes \
  --ignore-pattern '.trash/**' '**/.DS_Store'
```

The CLI creates the folder if needed and syncs in both directions. Keep it running to receive updates. Press Ctrl+C to stop it. To check the connection, save a note here and open it on another connected device.

## Running the server and CLI in 128 MB

The default server allows one upload or download at a time across all vaults and uses up to two SQLite connections per vault. On Linux and macOS the CLI starts Node with `--max-old-space-size=16 --max-semi-space-size=1` automatically. On platforms without `process.execve`, pass those options to Node at startup.

The file-size limits are separate. The CLI accepts 10 MiB by default and the server accepts 512 MiB. To sync a 1 GiB file, set `server.max_body_size_mb` to `1024` and run the CLI from `frontend/` with the following command.

```sh
node local-client-cli/dist/cli.js --config client.yaml --max-file-size-mb 1024
```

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
max_file_size_mb: 10
websocket_retry_interval_ms: 3500
log_level: INFO
quiet: true
health_port: 8374
```

Start the client and run the probe from another terminal once the client connects.

```sh
./node cli.js --config client.yaml
```

```sh
./node cli.js healthcheck --config client.yaml
```

You can also select the YAML file with `VAULTLINK_CONFIG`. Command-line options override environment variables, and environment variables override YAML. You can omit `token` from the file and supply `VAULTLINK_TOKEN` instead. A relative `local_path` in YAML resolves beside the config file. Paths supplied on the command line or in the environment resolve from the working directory.

For smol, extract the archive into `/volumes/local-client-cli/` and place the YAML at `config/local-client-cli/client.yaml` in the smol repo. The supervisor process entry can then run the bundled executable and probe from that directory.

```yaml
local-client-cli:
    directory: ../local-client-cli
    binary: node
    args: [cli.js, --config, client.yaml]
    health_check: [node, cli.js, healthcheck, --config, client.yaml]
```

## Choose what to sync

The CLI stores sync state in `.vaultlink/state.sqlite` and holds one writer lock per local vault. An old JSON checkpoint requires a new local folder. Preserve any unsynced edits in the old folder. The CLI excludes Git, Obsidian and VaultLink metadata directories throughout the vault and protects symlinks and special files. Quote each glob so the shell passes it through unchanged. Use `--max-file-size-mb` to change the 10 MiB file limit, or `--help` to see all options.

## Run the CLI with Docker

From the repository root, build the client and start it with a writable vault volume. Set `VAULTLINK_TOKEN` in the host environment first.

```sh
docker build -f frontend/local-client-cli/Dockerfile -t vaultlink-cli frontend
docker run --rm -v vaultlink-notes:/vault -e VAULTLINK_TOKEN \
  -e VAULTLINK_REMOTE_URI=https://sync.example.com \
  -e VAULTLINK_VAULT_NAME=notes vaultlink-cli
```

The container runs as UID 1000 by default. For a Linux bind mount, use `--user "$(id -u):$(id -g)"` to create downloaded files as the directory owner.
