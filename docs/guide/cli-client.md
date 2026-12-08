# Sync a folder with the CLI

Run the CLI on a machine where you want a local copy of the vault. It watches the folder while you work in any editor. Use a separate folder if the Obsidian plugin is already syncing on this machine.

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

## Choose what to sync

The CLI keeps its checkpoint in `.vaultlink/data.json` and migrates an existing `sync-data.json` on startup. Obsidian uses the same filename in its plugin directory. The CLI excludes both state locations, `.obsidian/` and `.git/`. The example also excludes trash and Finder metadata. Quote each glob so the shell passes it through unchanged. Use `--max-file-size-mb` to change the 10 MB file limit, or `--help` to see all options.


## Run the CLI with Docker

From the repository root, build the client and start it with a writable vault volume. Set `VAULTLINK_TOKEN` in the host environment first.

```sh
docker build -f frontend/local-client-cli/Dockerfile -t vaultlink-cli frontend
docker run --rm -v vaultlink-notes:/vault -e VAULTLINK_TOKEN \
  -e VAULTLINK_REMOTE_URI=https://sync.example.com \
  -e VAULTLINK_VAULT_NAME=notes vaultlink-cli
```

The container runs as UID 1000 by default. For a Linux bind mount, use `--user "$(id -u):$(id -g)"` to create downloaded files as the directory owner.
