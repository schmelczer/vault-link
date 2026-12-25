# Server configuration

VaultLink reads `config.yml` at startup. The generated file contains the defaults and the first user's token. For a native installation, edit the file in your server's working directory and restart the process.

## Edit the Docker configuration

For the container in [Run the server](../guide/server-setup), copy the configuration to a private directory on the host.

```sh
docker cp vaultlink:/data/config.yml ./config.yml
```

After editing, install the file and restart the container. Check the logs if the server fails to start.

```sh
docker exec -i vaultlink sh \
  -c 'umask 077 && cat > /data/config.new && mv /data/config.new /data/config.yml' < config.yml
docker restart vaultlink
docker logs --tail 20 vaultlink
```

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
| `server.cursor_timeout`              | `1m`                  | How long a device’s cursors stay visible without an update.                                              |
| `server.cors_allowed_origins`        | `["*"]`               | Browser origins allowed to connect. If restricting access, include the origin each browser client sends. |
| `database.max_connections_per_vault` | `2`                   | Maximum SQLite connections for each open vault.                                                          |
| `database.databases_directory_path`  | `databases`           | Directory containing the per-vault SQLite databases, relative to the working directory by default.       |

Run one server per database directory. The server takes an exclusive lock on `vaults/.server.lock` inside that directory so all connected clients share one notification hub per vault. Leave the file in place. The operating system releases the lock when the server exits.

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
