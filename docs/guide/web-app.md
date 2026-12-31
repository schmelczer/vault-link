# Use the web app

Edit Markdown notes, search your vault and preview images and PDFs in your browser. The [VaultLink server](./server-setup) includes the web app.

Open `http://127.0.0.1:3000/` on the server computer. On another device, open the server's HTTPS address, such as `https://sync.example.com/`.

## Connect your vault

The workspace starts in **Local only** mode. Connecting syncs files in both directions, including any files you've already created or imported in this browser. The browser stores your files and access token on this device.

1. Open **Workspace settings** in the top bar. Leave **Server URL** set to the address you opened.
2. For **Vault name**, choose a name for a new vault or enter the name used on your other devices. Paste your **Access token**. If you run the server, you'll find it under `users` in [`config.yml`](../config/server#give-someone-access).
3. To check for [merges and conflicts](../architecture/#before-the-first-sync) before connecting, select **Preview first sync**. Small text notes at the same path can merge automatically. Rename one first if you want to keep both notes separate. VaultLink keeps different binary attachments as separate files.
4. Select **Connect vault** and wait for **Up to date**. Select the sync status in the top bar to see pending transfers, review errors or choose **Sync now**.

During a transfer, **Sync activity** shows the current file, bytes transferred, speed and number of other files queued in that direction. Wait for **Up to date** before closing the tab.

To investigate a file, open **Sync activity** from the top bar and select **Check sync**. Search by path, status or part of the explanation. Expand a file to compare the saved copy with the last checkpoint and the server. The check leaves files unchanged and excludes unsaved editor changes. If the server is unavailable, the report uses the last checkpoint and shows a warning.

![Workspace settings with the notes vault, a masked access token and the Preview first sync button](./screenshots/settings.png){width=450}

Once the workspace has synced, its server and vault name are fixed. Use a separate browser profile for a different vault.

You can keep different notes open in multiple tabs. When you switch to another VaultLink tab, the previous tab saves your changes and pauses. The focused tab picks up editing and sync automatically. If a draft can’t be saved, return to the previous tab to resolve it before switching.

## Edit a note

In **Files**, choose **New note**, enter a name such as `Journal/Monday` and select **Create note**. Type `/` at the start of a line for formatting commands or `[[` to link another note. The editor saves automatically.

When the footer says **Saved on this device and synced to the server**, open the note on another connected device to check the change. In the web app, press **Ctrl+K** or **Cmd+K** to search file names, folders and note text.

<picture>
    <source media="(max-width: 640px)" srcset="./screenshots/mobile.png" />
    <img src="./screenshots/editor.png" alt="The synced Monday note in the Journal folder, with a checklist and a link to Coastal walks" />
</picture>

While connected, open **File history** and select **Show changes** to compare versions. **Restore** saves an older version as a new edit and keeps the intervening history.

## Restore a deleted file

Deleting a file or folder also removes it from the server and your other devices. If the deletion message is still visible, select **Undo**. Otherwise, you can recover a file from the recycle bin.

1. While connected, open **Recently deleted** in the sidebar. Check the original path, who deleted the file and when.
2. Select **Restore…**. Keep the original path in **Restore to** or enter a different one, including the extension. If another file already uses that path, choose a free name.
3. Select **Restore file**. VaultLink syncs the recovered file to your devices as a new document with its own history.

![Recently deleted with Journal/Monday.md selected for recovery as Journal/Monday recovered.md](./screenshots/restore.png){width=400}

The server offers deleted files for 30 days by default. The operator can [change the retention period or disable the recycle bin](../config/server#recycle-bin). Files deleted while the bin was disabled won't appear here. The size shown counts only the latest recoverable version of each file. Earlier versions remain in server storage after the recovery window closes.

## Work offline

After the first online visit, the browser caches the app. Syntax highlighting for a code language becomes available offline after you use that language online with the current app version. Let the vault finish syncing before going offline. You can keep editing local files, and the app syncs your changes when you reconnect. Clearing site data removes the local copy, including any edits that haven't synced.

To stop syncing while online, choose **Workspace settings → Pause sync**. VaultLink finishes any file change already in progress before pausing. Select **Connect vault** in the same settings to resume.

<style scoped>
img {
    margin: 24px auto;
    border-radius: 12px;
    box-shadow: 0 0 0 1px var(--vp-c-divider);
}
</style>
