# Run the server

One server can host several vaults. It creates a private `config.yml` with a random access token on first start and stores each vault in its own SQLite database.

## Start with Docker

Use the server and clients from the same API v4 revision. On the published site, **Source** opens the revision for this guide. Download and unpack its source archive, or use your existing checkout. Run these commands from its root.

```sh
docker build -t vaultlink-server ./sync-server
docker run -d --name vaultlink --restart unless-stopped \
  -p 127.0.0.1:3000:3000 -v vaultlink-data:/data vaultlink-server
```

Check that the server responds, then read the generated token from the `users` section.

```sh
curl -fsS http://127.0.0.1:3000/vaults/notes/config
docker exec vaultlink cat /data/config.yml
```

Look for `"supportedApiVersion":4` in the response. An unauthenticated request returns `"isAuthenticated":false`. Use `notes` as the vault name on each client.

To use a different config file in the image, mount it and set `VAULT_LINK_CONFIG` to its container path. Both the server and the Docker health check read that setting.

## Connect your devices

On the server computer, use `http://127.0.0.1:3000` as the server address. To connect a phone or another computer, put an HTTPS reverse proxy on the server host and forward HTTP and WebSocket traffic to `127.0.0.1:3000`. Give those devices the public HTTPS address.

With Caddy on the same host, point your domain at the server, allow inbound traffic on ports 80 and 443, and use this Caddyfile with your own hostname.

```text
sync.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

[Connect Obsidian](./obsidian-plugin) or [sync a folder with the CLI](./cli-client).

## Run a native binary

Use the executable from a matching API v4 build, or build it yourself with rustup. Run `cargo build --release --locked` in `sync-server/`. The executable is `target/release/sync_server` (`sync_server.exe` on Windows).

Start it from the directory where you want to keep `config.yml` and `databases/`. It listens on `127.0.0.1:3000` by default.

### Raspberry Pi Zero 2 W

On 32-bit Raspberry Pi OS, use `sync-server-linux-armv7` or the `linux/arm/v7` Docker image. On 64-bit, use `sync-server-linux-aarch64` or `linux/arm64`. Make a downloaded binary executable with `chmod +x` before running it. On a memory-constrained Pi, set `server.max_concurrent_uploads` to `1` and size `server.max_body_size_mb` for your attachments. [Server configuration](../config/server)

## Moving from API v2 or v3

Keep the old server data and client state as a backup. Start v4 with a fresh data directory or a new Docker volume. Seed it from one up-to-date copy of your vault files in a fresh client folder, leaving the old plugin and CLI state behind. Connect the remaining devices with empty vaults. The old version history stays with the backup.
