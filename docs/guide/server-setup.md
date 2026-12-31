# Run the server

One server can host several vaults. Choose [Docker](#start-with-docker) or a [native binary](#run-a-native-binary). Both include the web app and create a private `config.yml` with a random access token on first start. Each vault has its own SQLite database.

## Start with Docker

Create a directory for VaultLink. On Linux and macOS, run these commands as your regular user so Docker Compose can run the server with your user and group IDs.

```sh
mkdir vaultlink && cd vaultlink
mkdir -m 700 data
printf 'VAULTLINK_USER=%s:%s\n' "$(id -u)" "$(id -g)" > .env
```

Save this as `compose.yaml` next to `.env`. The bind mount keeps your configuration and vault databases in `./data` on the host across container upgrades.

```yaml
services:
    vaultlink:
        image: git.schmelczer.dev/andras/vault-link:latest
        restart: unless-stopped
        user: "${VAULTLINK_USER}"
        ports:
            - "127.0.0.1:3000:3000"
        volumes:
            - ./data:/data
```

If you're switching from the `vaultlink-data` Docker volume, stop the old server and copy the volume's contents into `./data` first. Make sure your user can read and write those files.

Start the server from the directory containing `compose.yaml`.

```sh
docker compose up -d
```

Open `./data/config.yml` on the host and find the access token under `users`. You can now [connect your devices](#connect-your-devices) or [edit the server configuration](../config/server#edit-the-docker-configuration).

To update the server, run `docker compose pull` followed by `docker compose up -d`.

Docker checks `http://localhost:3000/vaults/healthcheck/config` inside the container. To publish port 4000 on the host, change the mapping under `ports` to `"127.0.0.1:4000:3000"`. If you change the server's listening address or port inside the container, override `healthcheck.test` in `compose.yaml` to match.

## Run a native binary

Download the latest server for your platform.

| Platform                        | Download                                                                                                                           |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Linux x86-64                    | [sync-server-linux-x86_64](https://github.com/schmelczer/vault-link/releases/latest/download/sync-server-linux-x86_64)             |
| Linux x86-64 with musl (Alpine) | [sync-server-linux-x86_64-musl](https://github.com/schmelczer/vault-link/releases/latest/download/sync-server-linux-x86_64-musl)   |
| Linux ARM64                     | [sync-server-linux-aarch64](https://github.com/schmelczer/vault-link/releases/latest/download/sync-server-linux-aarch64)           |
| Linux ARMv7                     | `sync-server-linux-armv7` on the [latest Forgejo release](https://git.schmelczer.dev/andras/vault-link/releases/latest)            |
| Windows x86-64                  | [sync-server-windows-x86_64.exe](https://github.com/schmelczer/vault-link/releases/latest/download/sync-server-windows-x86_64.exe) |

Save the binary in the directory where you want to keep `config.yml` and `databases/`. Compare its SHA-256 hash with the value beside the filename under **Assets** on the [latest GitHub release](https://github.com/schmelczer/vault-link/releases/latest) or use `SHA256SUMS` from the same release as your binary.

On Linux, check the hash with `sha256sum sync-server-linux-x86_64`. If it matches, run the following commands. Substitute the filename you downloaded throughout.

```sh
chmod +x sync-server-linux-x86_64
./sync-server-linux-x86_64
```

On Windows, check the hash with `Get-FileHash .\sync-server-windows-x86_64.exe` in PowerShell. Run `.\sync-server-windows-x86_64.exe` from the same directory.

Leave the server running and open `config.yml` to find the access token under `users`.

### Raspberry Pi

Choose Linux ARMv7 for 32-bit Raspberry Pi OS or Linux ARM64 for 64-bit. Docker selects the matching image automatically.

The server defaults to one transfer at a time with no file size limit. To cap uploads, set `server.max_body_size_mb` in the [server configuration](../config/server).

## Connect your devices

Open `http://127.0.0.1:3000/` on the server computer to use the bundled web app. Choose a vault name and use it on every device that should share those files. The examples use `notes`.

To check the server from a terminal, run the following command. Look for `"supportedApiVersion":8` in the response. An unauthenticated request returns `"isAuthenticated":false`.

```sh
curl -fsS http://127.0.0.1:3000/vaults/notes/config
```

To connect a phone or another computer, put an HTTPS reverse proxy on the server host and forward HTTP and WebSocket traffic to `127.0.0.1:3000`. Give those devices the public HTTPS address.

With Caddy on the same host, point your domain at the server, allow inbound traffic on ports 80 and 443, and use this Caddyfile with your own hostname.

```text
sync.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

If an upload fails with HTTP 413, check the proxy’s request size limit and any [upload limit configured on the server](../config/server). Allow a little extra room for the multipart form. The Caddy example above needs no extra settings.

[Use the web app](./web-app), [connect Obsidian](./obsidian-plugin) or [sync a folder with the CLI](./cli-client).
