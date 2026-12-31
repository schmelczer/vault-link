# Server configuration

VaultLink reads `config.yml` at startup. The generated file contains the defaults and the first user's token. For a native installation, edit the file in your server's working directory and restart the process.

## Edit the Docker configuration

With the [Docker Compose setup](../guide/server-setup#start-with-docker), edit `./data/config.yml` directly on the host. The server reads the same file at `/data/config.yml`. Save your changes, then run these commands from the directory containing `compose.yaml` to restart the server and check the logs.

```sh
docker compose restart vaultlink
docker compose logs --tail 20 vaultlink
```

To use an existing `config.yml` instead, place it next to `compose.yaml` and make sure the server user can read it. Replace the `volumes` section under `vaultlink` with the following block. This mounts the file read-only at `/config.yml` and keeps the vault databases in `./data`.

```yaml
environment:
    VAULT_LINK_CONFIG: /config.yml
volumes:
    - ./data:/data
    - ./config.yml:/config.yml:ro
```

Run `docker compose up -d --force-recreate vaultlink` to apply the new mount. Repeat this command after editing `./config.yml` so Docker picks up the new file even if your editor replaces it when saving.

## Give someone access

Add an entry under `users` for each person. Generate a different token for each entry with `openssl rand -hex 32`. Use at least one printable ASCII character and leave no whitespace at either end of the token. This example grants Alice read and write access to the `notes` vault.

```yaml
users:
    - name: alice
      token: "replace-with-a-generated-token"
      allowed_vaults: [notes]
```

Omitting `allowed_vaults` grants access to every vault, including future vaults. An empty list grants access to none. To revoke access, remove the entry and restart the server.

## Common settings

| YAML key                             | Default               | What it controls                                                                                         |
| ------------------------------------ | --------------------- | -------------------------------------------------------------------------------------------------------- |
| `server.host` / `server.port`        | `127.0.0.1` / `3000`  | Listen address and port. The Docker image defaults to `0.0.0.0` inside the container.                    |
| `server.mergeable_file_extensions`   | `[md, markdown, txt]` | Text file extensions eligible for automatic merging. Use lowercase names without a leading dot.          |
| `server.max_body_size_mb`            | Unlimited             | Optional upload limit in MiB, excluding multipart framing. Set a positive integer or omit for no limit.  |
| `server.max_concurrent_transfers`    | `1`                   | Total uploads and downloads allowed at once across all vaults.                                           |
| `server.trash_retention_days`        | `30`                  | Days to offer deleted files for restoration. Set to `0` to disable the recycle bin.                      |
| `server.cursor_timeout`              | `1m`                  | How long a device’s cursors stay visible without an update.                                              |
| `server.cors_allowed_origins`        | `["*"]`               | Browser origins allowed to connect. If restricting access, include the origin each browser client sends. |
| `database.max_connections_per_vault` | `2`                   | Maximum SQLite connections for each open vault.                                                          |
| `database.databases_directory_path`  | `databases`           | Directory containing the per-vault SQLite databases, relative to the working directory by default.       |

Run one server per database directory. The server takes an exclusive lock on `vaults/.server.lock` inside that directory so all connected clients share one notification hub per vault. Leave the file in place. The operating system releases the lock when the server exits.

## Recycle bin

The server records each file’s path and latest content version when a device deletes it. Anyone with access to that vault can restore the file under its original name or a different free name. A restored file starts a new document history. Files deleted before the server upgrade have no recorded deletion path and won’t appear in the recycle bin.

The retention window applies to listing and restoring files. The server removes expired recycle bin entries on the next deletion in that vault. It keeps the underlying version history, including the file bytes. The total shown in the recycle bin counts the latest versions of recoverable files. The SQLite database can use more space.

## Back up the server

Back up `config.yml` and the entire database directory (`databases/` by default). Keep backups private because they contain vault contents and access tokens.

**While the server is running**, we recommend a [read-only Btrfs snapshot](https://btrfs.readthedocs.io/en/latest/btrfs-subvolume.html). Keep the configuration, databases and [SQLite write-ahead logs](https://sqlite.org/wal.html#the_wal_file) (`-wal` files) in one subvolume. A snapshot skips the contents of nested subvolumes.

For example, if `/srv/vaultlink` is the data subvolume and `/srv/backups` is an existing directory on the same Btrfs filesystem, run this on the host.

```sh
sudo btrfs subvolume snapshot -r /srv/vaultlink "/srv/backups/vaultlink-$(date +%Y%m%d-%H%M%S)"
```

Copy the snapshot's contents to a separate disk or another host so you can recover if the original disk fails.

**Without a snapshot**, stop the server before copying the data directory. Restart it once the copy finishes.

**To restore**, stop the server, replace the data directory with a writable copy of the backup, then restart the server.
