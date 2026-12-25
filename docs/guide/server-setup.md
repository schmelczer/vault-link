# Run the server

One server can host several vaults. Choose [Docker](#start-with-docker) or a [native binary](#run-a-native-binary). Both include the web app and create a private `config.yml` with a random access token on first start. Each vault has its own SQLite database.

## Start with Docker

Pull the latest server image from Forgejo. The `vaultlink-data` volume keeps your configuration and vaults between container upgrades.

```sh
docker pull git.schmelczer.dev/andras/vault-link:latest
docker run -d --name vaultlink --restart unless-stopped \
  -p 127.0.0.1:3000:3000 -v vaultlink-data:/data \
  git.schmelczer.dev/andras/vault-link:latest
```

Read the access token under `users` and [connect your devices](#connect-your-devices).

```sh
docker exec vaultlink cat /data/config.yml
```

To use a different config file, mount it and set `VAULT_LINK_CONFIG` to its container path. To update the server, pull the image again, stop and remove the old container, then repeat the `docker run` command with the same volume.

Docker checks `http://localhost:3000/vaults/healthcheck/config` inside the container. To publish a different host port, use a mapping such as `-p 127.0.0.1:4000:3000`. If you change the server's listening address or port inside the container, use `docker run --health-cmd` to override the check.

## Run a native binary

Download the file for your platform. These links always point to the [latest Forgejo release](https://git.schmelczer.dev/andras/vault-link/releases/latest).

| Platform                        | Download                                                                                                                               |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Linux x86-64                    | [sync-server-linux-x86_64](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/sync-server-linux-x86_64)             |
| Linux x86-64 with musl (Alpine) | [sync-server-linux-x86_64-musl](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/sync-server-linux-x86_64-musl)   |
| Linux ARM64                     | [sync-server-linux-aarch64](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/sync-server-linux-aarch64)           |
| Linux ARMv7                     | [sync-server-linux-armv7](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/sync-server-linux-armv7)               |
| Windows x86-64                  | [sync-server-windows-x86_64.exe](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/sync-server-windows-x86_64.exe) |

Save the binary in the directory where you want to keep `config.yml` and `databases/`. Download [SHA256SUMS](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/SHA256SUMS) to the same directory to verify the file.

On Linux, open a terminal in that directory. Substitute the filename you downloaded in the last two commands.

```sh
sha256sum --check --ignore-missing SHA256SUMS
chmod +x sync-server-linux-x86_64
./sync-server-linux-x86_64
```

On Windows, compare the output of `Get-FileHash .\sync-server-windows-x86_64.exe` in PowerShell with the matching entry in `SHA256SUMS`. Run `.\sync-server-windows-x86_64.exe` from the same directory.

Leave the server running and open `config.yml` to find the access token under `users`.

### Raspberry Pi Zero 2 W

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

[Connect Obsidian](./obsidian-plugin), [use the web app](./web-app) or [sync a folder with the CLI](./cli-client).
