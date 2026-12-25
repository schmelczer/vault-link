# Use the web app

Edit Markdown notes, search your vault and preview images and PDFs in your browser. The [VaultLink server](./server-setup) includes the web app, so you can use it without installing Obsidian.

Open `http://127.0.0.1:3000/` on the server computer. On another device, open the server's HTTPS address, such as `https://sync.example.com/`.

## Connect your vault

The workspace starts in **Local only** mode. Connecting syncs files in both directions, including any files you've already created or imported in this browser. The browser stores your files and access token on this device.

1. Open **Workspace settings** in the top bar. Leave **Server URL** set to the address you opened.
2. For **Vault name**, choose a name for a new vault or enter the name used on your other devices. Paste your **Access token**. If you run the server, you'll find it under `users` in [`config.yml`](../config/server#give-someone-access).
3. Select **Connect vault** and wait for **Up to date**. Select the sync status in the top bar to see pending transfers, review errors or choose **Sync now**.

Once the workspace has synced, its server and vault name are fixed. Use a separate browser profile for a different vault.

You can keep different notes open in multiple tabs. When you switch to another VaultLink tab, the previous tab saves your changes and pauses. The focused tab picks up editing and sync automatically. If a draft can’t be saved, return to the previous tab to resolve it before switching.

## Edit a note

In **Files**, choose **New note**, enter a name such as `Journal/Monday` and select **Create note**. Type `/` at the start of a line for formatting commands or `[[` to link another note. The editor saves automatically.

When the footer says **Saved on this device and synced to the server**, open the note on another connected device to check the change. In the web app, press **Ctrl+K** or **Cmd+K** to search file names, folders and note text.

While connected, open **File history** and select **Show changes** to compare versions. **Restore** saves an older version as a new edit and keeps the intervening history.

## Work offline

After the first online visit, the browser caches the app. Let the vault finish syncing before going offline. You can keep editing local files, and the app syncs your changes when you reconnect. Clearing site data removes the local copy, including any edits that haven't synced.

To stop syncing while online, choose **Workspace settings → Pause sync**. Select **Connect vault** in the same settings to resume.
