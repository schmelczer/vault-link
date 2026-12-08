# Connect Obsidian

You'll need the server address, a token and the remote vault name. If you host the server, the token is in `config.yml`. [Run the server](./server-setup)

## Install in your vault

Get `main.js`, `manifest.json` and `styles.css` from whoever runs your server. Copy all three into `.obsidian/plugins/vault-link/` inside your vault on each device. Create the directory if needed. Reload Obsidian, allow community plugins and enable **VaultLink** under **Settings → Community plugins**.

If you're building the plugin yourself, use Node.js 25 and the same source checkout as the server. From the repository root, run these commands. The three files will be in `obsidian-plugin/dist/`.

```sh
cd frontend
npm ci
npm run build -w sync-client -w vault-link-obsidian-plugin
```

## Start syncing

Use an empty local vault when joining an existing remote vault. If both already contain a different attachment at the same path, the first sync can replace the local copy. [How VaultLink handles conflicting edits](../architecture/#when-two-devices-edit-the-same-file)

1. Open **Settings → VaultLink**. Enter the HTTP or HTTPS base URL in **Server address**, such as `http://localhost:3000` for a local server or `https://sync.example.com` for a hosted server. For a remote server, use the HTTPS address supplied by its operator.
2. Paste your **Access token** and set **Vault name** to the name on the server, such as `notes`. The local folder can have a different name.
3. Select **Apply & test connection**. When the connection succeeds, turn on **Enable sync**.

To check sync, create a note on one device and open it on the other. Edit it there and check that the change appears on the first device.

## When a file is missing

Open **Show history** for recent sync activity or **Show logs** for connection errors. Check **Ignore patterns** (one pattern per line) and **Maximum file size to be uploaded (MB)**. The default limit is 10 MB. The plugin skips the vault's configuration folder (usually `.obsidian/`), `.git/`, `.trash/` and `.DS_Store` files by default.
