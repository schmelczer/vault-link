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

See the [configuration reference](https://git.schmelczer.dev/andras/vault-link/src/branch/main/docs/guide/cli-client.md#configuration-reference) for command-line flags, environment variables, YAML settings and defaults.

The client reserves Git and VaultLink metadata directories at every depth, including case variants. All other ordinary files can sync, including hidden and temporary files of any size. Keep private files outside the vault. Symlinks, hard links and special files are protected during reconciliation.

## Storage and recovery

The CLI streams file contents and computes hashes incrementally by default. Concurrent text edits become separate files if any merge input exceeds 16 KiB. Allow room for staged downloads and the destination copy. See [running the server and CLI in 128 MB](https://git.schmelczer.dev/andras/vault-link/src/branch/main/docs/guide/cli-client.md#running-the-server-and-cli-in-128-mb).

The CLI uses SQLite transactions in `.vaultlink/state.sqlite` for document state, upload receipts and pending moves. The open database holds the vault's writer lock. Runtime settings and credentials come from the command line, environment or YAML. If the SQLite checkpoint is missing, the CLI starts a fresh sync with the files on disk. It leaves unrelated metadata alone.

Use a filesystem that supports SQLite locks. The client pins the vault and state directory identities so replacing or unmounting them suspends reconciliation. After a crash, the next scan reclaims abandoned write files. Recovery only processes write and move staging files. Other private staging entries stay local.

Moves create the destination exclusively and keep a recovery copy until the checkpoint commits. On a single volume with hard link support, the destination keeps the original file identity, so writes through open file handles follow the move. Across volumes or without hard link support, the CLI copies the file. Writers must reopen the destination to continue editing it. If another file takes the destination during a move, recovery preserves the staged bytes under a `recovered-…` sibling name.

Guarded deletes compare the live bytes immediately before unlinking. Replacements check the current file before renaming the staged content over it. A concurrent save between the check and the unlink or rename can be lost. Newly created files can be visible while their contents are being copied. On Windows, directory flushes are unavailable through Node.

## Monitoring and tests

`vaultlink healthcheck` probes the live daemon. Supply the same `--config` file or `VAULTLINK_HEALTH_PORT` in both processes. Success requires the original vault and checkpoint, an active watcher, a connected WebSocket, and a successful reconciliation within the past 150 seconds. Reconnecting or restarting the watcher requires a fresh reconciliation. The Docker image uses the same probe. The process retries transient failures and releases the writer lock on shutdown.

```sh
cd frontend
npm test -w local-client-cli
```
