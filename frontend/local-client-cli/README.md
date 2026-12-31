# VaultLink Local CLI

Sync a folder bidirectionally with a VaultLink server. The CLI exits if the initial WebSocket handshake fails. Once connected, it watches local changes and reconciles once a minute to catch missed notifications.

## Installation

With Node.js 26 or later, install or update the CLI from Forgejo.

```sh
npm install --global --registry=https://git.schmelczer.dev/api/packages/andras/npm/ vault-link-cli@latest
vaultlink --version
```

For offline installation, Docker and YAML configuration, see the [CLI guide](https://git.schmelczer.dev/andras/vault-link/src/branch/main/docs/guide/cli-client.md).

Set the token in the environment and start the client with a new folder.

```sh
export VAULTLINK_TOKEN='replace-with-your-access-token'

vaultlink --local-path ./notes --remote-uri https://sync.example.com --vault-name notes
```

## Configuration

Use `--config client.yaml` or `VAULTLINK_CONFIG` to select a YAML file. CLI settings override environment variables, which override YAML values. Relative local paths in YAML resolve beside the config file. The client excludes its active YAML file and dot-suffixed backups such as `client.yaml.bak` when the file is inside the synced folder.

| Option                          | Environment variable                    | Meaning                                                                                           |
| ------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `-l, --local-path`              | `VAULTLINK_LOCAL_PATH`                  | Folder to sync                                                                                    |
| `-r, --remote-uri`              | `VAULTLINK_REMOTE_URI`                  | HTTP(S) base URL, optionally with a path prefix                                                   |
| `-t, --token`                   | `VAULTLINK_TOKEN`                       | Server access token                                                                               |
| `-v, --vault-name`              | `VAULTLINK_VAULT_NAME`                  | Trimmed, case-insensitive server vault name                                                       |
| `--max-file-size-mb`            | `VAULTLINK_MAX_FILE_SIZE_MB`            | Maximum file size in MiB, unlimited by default                                                    |
| `--ignore-pattern`              | `VAULTLINK_IGNORE_PATTERNS`             | Repeatable CLI glob. The environment accepts a JSON array, e.g. `["private notes/**","**/*.tmp"]` |
| `--websocket-retry-interval-ms` | `VAULTLINK_WEBSOCKET_RETRY_INTERVAL_MS` | Reconnect delay, default 3500 ms                                                                  |
| `--log-level`                   | `VAULTLINK_LOG_LEVEL`                   | DEBUG, INFO, WARNING, ERROR. Default INFO                                                         |
| `-q, --quiet`                   | `VAULTLINK_QUIET`                       | Suppress the startup banner. The environment accepts true or false                                |
| YAML `health_port`              | `VAULTLINK_HEALTH_PORT`                 | Optional loopback health listener. Docker sets 8374                                               |

The client excludes Git and VaultLink metadata directories at every depth, including case variants. Use `--ignore-pattern` to exclude private files in other hidden directories. Symlinks, hard links and special files are protected during reconciliation.

## Storage and recovery

The CLI streams file contents and computes hashes incrementally by default. Concurrent text edits become separate files if any merge input exceeds 16 KiB. Allow room for staged downloads and the destination copy. See [running the server and CLI in 128 MB](https://git.schmelczer.dev/andras/vault-link/src/branch/main/docs/guide/cli-client.md#running-the-server-and-cli-in-128-mb).

The CLI uses SQLite transactions in `.vaultlink/state.sqlite` for document state, upload receipts and pending moves. The open database holds the vault's writer lock. Runtime settings and credentials come from the command line, environment or YAML. If the SQLite checkpoint is missing, the CLI starts a fresh sync with the files on disk. It leaves unrelated metadata alone.

Use a filesystem that supports SQLite locks. The client pins the vault and state directory identities so replacing or unmounting them suspends reconciliation. After a crash, the next scan reclaims abandoned write files. Recovery only processes write and move staging files. Other private staging entries stay on disk and are excluded from sync.

Moves stage a complete copy before removing the source and create the destination exclusively. Recovery uses the identity of the file the client created to recognize a completed move. If another file occupies the destination, recovery preserves the staged bytes under a `recovered-…` sibling name. Writes through an old open file descriptor continue to affect the old inode.

Guarded deletes compare the live bytes immediately before unlinking. Replacements check the current file before renaming the staged content over it. A concurrent save between the check and the unlink or rename can be lost. Newly created files can be visible while their contents are being copied. On Windows, directory flushes are unavailable through Node.

## Monitoring and tests

`vaultlink healthcheck` probes the live daemon. Supply the same `--config` file or `VAULTLINK_HEALTH_PORT` in both processes. Success requires the original vault and checkpoint, an active watcher, a connected WebSocket, and a successful reconciliation within the past 150 seconds. Reconnecting or restarting the watcher requires a fresh reconciliation. The Docker image uses the same probe. The process retries transient failures and releases the writer lock on shutdown.

```sh
cd frontend
npm test -w local-client-cli
```
