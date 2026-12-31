# Connect Obsidian

You'll need the server address, a token and the remote vault name. If you host the server, the token is in `config.yml`. [Run the server](./server-setup)

## Install in your vault

1. Download [main.js](https://github.com/schmelczer/vault-link/releases/latest/download/main.js), [manifest.json](https://github.com/schmelczer/vault-link/releases/latest/download/manifest.json) and [styles.css](https://github.com/schmelczer/vault-link/releases/latest/download/styles.css) from the latest GitHub release.
2. Create `.obsidian/plugins/vault-link/` inside your vault and copy all three files directly into that folder.
3. Reload Obsidian, allow community plugins and enable **VaultLink** under **Settings → Community plugins**.

Repeat these steps on each device. To update, close Obsidian and replace only those three files. Leave `data.json`, `data.json.log.0` and `data.json.log.1` in place if present. Together they hold your settings and sync state.

You can also extract `vault-link.zip` from the [latest Forgejo release](https://git.schmelczer.dev/andras/vault-link/releases/latest) into the same plugin folder.

## Start syncing

An empty local vault is the simplest way to join an existing remote vault. If both contain different binary attachments at the same path, the server copy keeps its name and the local copy syncs under a name containing `(conflict …)`. Small text notes at the same path can merge automatically. Rename one before syncing if you want to keep the notes separate.

1. Open **Settings → VaultLink**. Enter the HTTP or HTTPS base URL in **Server address**, such as `http://localhost:3000` for a local server or `https://sync.example.com` for a hosted server. For a remote server, use the HTTPS address supplied by its operator.
2. Paste your **Access token**. For **Vault name**, choose a name for a new vault or enter the name used on your other devices. The local folder can have a different name.
3. Select **Apply & test connection**. Once connected, you can select **Preview first sync** to [review expected changes](../architecture/#before-the-first-sync) without changing files.
4. Turn on **Enable sync** to start syncing in both directions.

To check sync, create a note on one device and open it on the other. Edit it there and check that the change appears on the first device.

During a transfer, the status bar shows the direction, bytes transferred, speed and number of other files queued in that direction. Open **Settings → VaultLink** to see the file name too.

## When a file is missing

Open **Show history** for recent sync activity or **Show logs** for connection errors. Check **Ignore patterns** (one pattern per line). The plugin skips the vault's configuration folder (usually `.obsidian/`), `.git/`, `.trash/` and `.DS_Store` files by default.

**Maximum file size (MiB)** is unlimited by default. Clear any saved value to remove the plugin's limit.

If a deletion has already synced, you can [restore the file in the web app](./web-app#restore-a-deleted-file) while it remains in the recycle bin.
