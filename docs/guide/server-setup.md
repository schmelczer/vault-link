# Run the server

One server can host several vaults. It creates a private `config.yml` with a random access token on first start and stores each vault in its own SQLite database.

## Start with Docker

Open **Source** to download and unpack the source archive, or use your existing checkout. Run these commands from the repository root.

```sh
docker build -f sync-server/Dockerfile -t vaultlink-server .
docker run -d --name vaultlink --restart unless-stopped \
  -p 127.0.0.1:3000:3000 -v vaultlink-data:/data vaultlink-server
```

Check that the server responds, then read the generated token from the `users` section.

```sh
curl -fsS http://127.0.0.1:3000/vaults/notes/config
docker exec vaultlink cat /data/config.yml
```

Look for `"supportedApiVersion":8` in the response. An unauthenticated request returns `"isAuthenticated":false`. Use `notes` as the vault name on each client. Open `http://127.0.0.1:3000/` to use the bundled VaultLink web app.

To use a different config file in the image, mount it and set `VAULT_LINK_CONFIG` to its container path.

Docker checks `http://localhost:3000/vaults/healthcheck/config` inside the container. To publish a different host port, use a mapping such as `-p 127.0.0.1:4000:3000`. If you change the server's listening address or port inside the container, use `docker run --health-cmd` to override the check.

## Connect your devices

On the server computer, use `http://127.0.0.1:3000` as the server address. To connect a phone or another computer, put an HTTPS reverse proxy on the server host and forward HTTP and WebSocket traffic to `127.0.0.1:3000`. Give those devices the public HTTPS address.

With Caddy on the same host, point your domain at the server, allow inbound traffic on ports 80 and 443, and use this Caddyfile with your own hostname.

```text
sync.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

If an upload fails with HTTP 413, check the proxy’s request size limit and any [upload limit configured on the server](../config/server). Allow a little extra room for the multipart form. The Caddy example above needs no extra settings.

[Connect Obsidian](./obsidian-plugin), [use the web app](./web-app) or [sync a folder with the CLI](./cli-client).

## Run a native binary

To build the server yourself, install Node.js 26 and rustup and run these commands from the repository root.

```sh
cd frontend
npm ci -w sync-client -w vaultlink-web
npm run build -w vaultlink-web
cd ../sync-server
cargo build --release --locked
```

The executable at `sync-server/target/release/sync_server` (`sync_server.exe` on Windows) includes the web app and all its assets.

Start it from the directory where you want to keep `config.yml` and `databases/`. It listens on `127.0.0.1:3000` by default.

### Raspberry Pi Zero 2 W

If you used `scripts/release/build.sh`, copy the binary for your version of Raspberry Pi OS from `release/` to the Pi. Use `sync-server-linux-armv7` for 32-bit or `sync-server-linux-aarch64` for 64-bit. Make the file executable with `chmod +x` if needed.

For Docker, use `linux/arm/v7` on 32-bit or `linux/arm64` on 64-bit.

The server defaults to one transfer at a time with no file size limit. To cap uploads, set `server.max_body_size_mb` in the [server configuration](../config/server).
