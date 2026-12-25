# Connect Obsidian

You'll need the server address, a token and the remote vault name. If you host the server, the token is in `config.yml`. [Run the server](./server-setup)

## Install in your vault

1. Download the [latest VaultLink plugin ZIP](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/vault-link.zip) from Forgejo.
2. Create `.obsidian/plugins/vault-link/` inside your vault. Extract the ZIP there so that `main.js`, `manifest.json` and `styles.css` sit directly in that folder.
3. Reload Obsidian, allow community plugins and enable **VaultLink** under **Settings → Community plugins**.

Repeat these steps on each device. To update, close Obsidian and replace just those three files, keeping your existing `data.json`.

You can also download the files individually from Forgejo. Save [main.js](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/main.js), [manifest.json](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/manifest.json) and [styles.css](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/styles.css) in the same plugin folder.

## Start syncing

Use an empty local vault when joining an existing remote vault. If both already contain a different attachment at the same path, the first sync can replace the local copy. [How VaultLink handles conflicting edits](../architecture/#when-two-devices-edit-the-same-file)

1. Open **Settings → VaultLink**. Enter the HTTP or HTTPS base URL in **Server address**, such as `http://localhost:3000` for a local server or `https://sync.example.com` for a hosted server. For a remote server, use the HTTPS address supplied by its operator.
2. Paste your **Access token**. For **Vault name**, choose a name for a new vault or enter the name used on your other devices. The local folder can have a different name.
3. Select **Apply & test connection**. When the connection succeeds, turn on **Enable sync**.

To check sync, create a note on one device and open it on the other. Edit it there and check that the change appears on the first device.

## When a file is missing

Open **Show history** for recent sync activity or **Show logs** for connection errors. Check **Ignore patterns** (one pattern per line). The plugin skips the vault's configuration folder (usually `.obsidian/`), `.git/`, `.trash/` and `.DS_Store` files by default.

**Maximum file size (MiB)** is unlimited by default. Clear any saved value to remove the plugin's limit.
