# Sync a folder with the CLI

Run the CLI on a machine where you want a local copy of the vault. It watches the folder while you work in any editor.

## Install with npm

Install Node.js 26 or later and npm on the machine that will run the CLI. This also applies to 64-bit Raspberry Pi OS. Then install or update the CLI from the Forgejo npm registry.

```sh
npm install --global --registry=https://git.schmelczer.dev/api/packages/andras/npm/ vault-link-cli@latest
vaultlink --version
```

For an offline install, download `vault-link-cli.tgz` from the [latest Forgejo release](https://git.schmelczer.dev/andras/vault-link/releases/latest), then run `npm install --global ./vault-link-cli.tgz` in the download directory.

The [Docker image](#run-the-cli-with-docker) includes Node.js.

## Connect the folder

Set `VAULTLINK_TOKEN` to your server access token. Use printable ASCII without leading or trailing spaces or newlines. To keep it out of shell history, use a [private YAML file](#run-with-a-yaml-config) instead.

```sh
export VAULTLINK_TOKEN='replace-with-your-access-token'
```

For `--vault-name`, choose a name for a new vault or use the name of an existing vault. The examples use `notes`. The local folder can have a different name. If an option value starts with `--`, use an equals sign, as in `--vault-name=--notes`.

An empty folder is the simplest way to join an existing vault. If you already have files locally, VaultLink uploads them too. When two different binary attachments share a path, the server copy keeps its name and the local copy syncs under a name containing `(conflict …)`. Small text notes at the same path can merge automatically. Rename one before syncing if you want to keep the notes separate.

Run this command to start syncing with a server on the same machine. For another host, use its HTTPS URL.

```sh
vaultlink \
  --local-path "$HOME/notes" \
  --remote-uri http://127.0.0.1:3000 \
  --vault-name notes
```

The CLI creates the folder if needed and syncs in both directions. Keep it running to receive updates. Press Ctrl+C to stop it. To check the connection, save a note here and open it on another connected device.

In an interactive terminal the CLI shows the active file, bytes transferred, speed and number of other files queued in the same direction. Use `--quiet` to hide progress and the startup banner. Redirecting standard error to a file also suppresses progress updates.

## Running the server and CLI in 128 MB

The default server allows one upload or download at a time across all vaults and uses up to two SQLite connections per vault. The CLI uses Node's default heap size and honours `NODE_OPTIONS`. For a vault with a small number of files, you can opt into the smaller heap used for the memory test.

```sh
NODE_OPTIONS='--max-old-space-size=16 --max-semi-space-size=1' vaultlink --config client.yaml
```

The CLI keeps the document list in memory. If Node reports a heap allocation failure for a vault with many files, remove the small heap limits or increase them.

The CLI has no file size limit. The server accepts uploads of any size by default. They stream files in chunks and stage writes on disk, so you can sync files larger than the available RAM on either machine. To remove a saved upload limit, delete `server.max_body_size_mb` from the server's `config.yml` and restart the server.

Allow several times the file size in free disk space for staging, SQLite history and the write-ahead log. Check proxy request sizes and timeouts. If any input to a three-way text merge exceeds 16 KiB, the client saves concurrent edits as separate files.

The CLI times out a streaming transfer after 30 minutes without progress. The server's `server.response_timeout` defaults to 30 minutes for the whole request. Raise it and any proxy timeouts for longer transfers. Once the first sync succeeds, the health probe counts ongoing transfer progress when checking for a stalled sync.

The heap settings limit only part of the CLI's memory. To enforce a budget, run both processes in a shared Linux cgroup with swap disabled. The file-size test runs one server and one CLI with one vault, sets a 120,000,000-byte cgroup limit and checks the peak against 128,000,000 bytes. Many files or multiple clients can require more memory.

## Run with a YAML config

Save `client.yaml` in the client service directory, outside the folder being synced. Restrict read access if it contains a token.

```yaml
local_path: files
remote_uri: http://127.0.0.1:3000
vault_name: notes
token: "replace-with-your-access-token"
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

## Configuration reference

| Option                          | Environment variable                    | Meaning                                                            |
| ------------------------------- | --------------------------------------- | ------------------------------------------------------------------ |
| `-l, --local-path`              | `VAULTLINK_LOCAL_PATH`                  | Folder to sync                                                     |
| `-r, --remote-uri`              | `VAULTLINK_REMOTE_URI`                  | HTTP(S) base URL, optionally with a path prefix                    |
| `-t, --token`                   | `VAULTLINK_TOKEN`                       | Server access token                                                |
| `-v, --vault-name`              | `VAULTLINK_VAULT_NAME`                  | Trimmed, case-insensitive server vault name                        |
| `--websocket-retry-interval-ms` | `VAULTLINK_WEBSOCKET_RETRY_INTERVAL_MS` | Reconnect delay, default 3500 ms                                   |
| `--log-level`                   | `VAULTLINK_LOG_LEVEL`                   | DEBUG, INFO, WARNING, ERROR. Default INFO                          |
| `-q, --quiet`                   | `VAULTLINK_QUIET`                       | Suppress the startup banner. The environment accepts true or false |
| YAML `health_port`              | `VAULTLINK_HEALTH_PORT`                 | Optional loopback health listener. Docker sets 8374                |

## Files and local state

The CLI syncs ordinary files of any size, including hidden files and temporary files. Before connecting an existing folder, move private settings, access tokens and anything else you want to keep local outside the vault.

The CLI stores sync state in `.vaultlink/state.sqlite` and holds one writer lock per local vault. It reserves `.git`, `.vaultlink` and `.vault-link-sync` at every depth, including case variants. It protects symlinks, hard links and special files. If the active YAML file is inside the vault, the CLI keeps it and dot-suffixed backups such as `client.yaml.bak` local.

Keep vaults in separate folders. If the CLI detects nested vault metadata, it warns that ordinary files in the child folder can sync to both vaults.

If a missing file's last known device differs from the device now holding its parent folder, the CLI pauses sync and retries. Reconnect the original volume before continuing. A replacement folder on the same device can look like an intentional deletion. Pause sync before changing mounts.

The CLI syncs local deletions to the server and your other devices automatically. You can [restore a deleted file in the web app](./web-app#restore-a-deleted-file) while it remains in the recycle bin.

When the server rejects a possible replacement because of its size, the CLI keeps the previous server copy and logs both paths. An editor can replace the original file during a save, even after a rename. If a file disappears in the same scan that discovers new or replaced content, the CLI may wait for that content to upload before sending the deletion. A file that already coexisted with the original and stayed unchanged won't block the deletion.

To finish a held deletion, reduce the file size or raise the server upload limit. Other uploads can continue. When a file replaces a folder or vice versa, other devices may see a temporary conflict name until the replacement finishes. A protected local path blocking an incoming file also keeps the client unhealthy until the obstruction clears.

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
