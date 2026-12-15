# VaultLink web app

A local-first Svelte workspace for Markdown notes, photos, PDFs, and other vault files. Webpack bundles the app, editor, fonts, and offline shell.

## Run locally

Install mkcert (`brew install mkcert` on macOS). From the repository root, using Node 25, start the app and local sync server together.

```sh
npm ci --prefix frontend
scripts/dev.sh
```

Open `https://localhost:5173` on the dev computer. On another device on the same Wi-Fi, open the HTTPS **On Your Network** address printed by webpack. Restart the dev server if the computer's LAN address changes so the new address is included in the certificate.

In **Workspace settings**, the server URL defaults to the app's HTTPS address. Use vault `default` and a token from `sync-server/config-e2e.yml`. Webpack forwards vault requests and WebSocket connections to the local sync server on port 3000. To run only the web app, use `npm run dev -w vaultlink-web` from `frontend/`. You can also enter the HTTPS URL of another VaultLink API v6 server.

Connecting includes existing local files in that vault. Pause sync in settings to continue working locally. VaultLink keeps one vault identity and one active editing tab per browser storage partition.

### Trust the development certificate

On the dev computer, run `mkcert -install` once to trust the local certificate authority. For each additional device, transfer only the public certificate at `$(mkcert -CAROOT)/rootCA.pem` from the dev computer and install it as a trusted CA.

On iPhone or iPad, AirDrop `rootCA.pem`, install the downloaded profile in Settings, then enable full trust under **Settings → General → About → Certificate Trust Settings**. On Android, choose **Install a certificate → CA certificate** in Settings. [mkcert mobile setup](https://github.com/FiloSottile/mkcert#mobile-devices)

## Install and use offline

```sh
npm run build -w vaultlink-web
```

Serve the contents of `web-app/dist/` from a directory on an HTTPS static host, or use localhost. The production build caches the app and its editor after the first online visit. The workspace reports an installation failure if a required asset cannot be cached. Serve `sw.js` and `index.html` with revalidation so updates reach installed clients. When hosting separately from the sync server, include the app origin in the server's `cors_allowed_origins` list if an allowlist is configured.

On iPhone or iPad, open the app in Safari and choose **Share → Add to Home Screen**. Connect the vault inside the installed app. Safari and the installed app can use separate storage partitions. The app targets modern browsers with IndexedDB, Web Locks, and the APIs used by sync-client, including `AbortSignal.any`.

## Editing and files

- The workspace opens in **Files**. Each folder lists its subfolders and files together. Use **New note**, **New folder**, **Import files**, or **Import folder** in the directory where you want them. Drag files or whole folders from the list or sidebar tree onto a destination folder. You can also drag files from Starred or Recent. Drop an item on **Files** to move it to the root, or on a breadcrumb in the top bar to move it up the folder path.
- Right-click a file or folder, press Shift-F10 on a focused item, or tap the three dots in the file list for actions. **Copy link** copies a URL for this browser workspace.
- Drag the sidebar divider to resize it, or focus it and use the arrow keys. Double-click the divider or press Enter to restore its default width. In **Workspace settings**, choose **System**, **Light**, or **Dark** under **Appearance**. The browser remembers your width and appearance.
- In the left sidebar, click a folder’s chevron to expand or collapse it. Use **Expand all folders** and **Collapse all folders** beside **Workspace** to change the whole tree. Select a folder name to browse its contents or a file name to open it. Use **Show more in tree** for longer lists. On a small screen, open the tree with **Toggle navigation**.
- Inside a folder, use **Rename or move folder** to change its name or parent, or **Delete folder** to remove it and its contents. Empty folders you create stay on this device. Their files and paths sync to the connected vault. A synced path sets the capitalization of matching empty folders on this device. If a file or folder changes while its delete dialog is open, review the changes and open the dialog again.
- Start a note with **New note**. Include folders in its name, for example `Journal/Monday`. Click or tap a file’s title to rename it inline. The title field hides the extension and preserves it when saving. Edit the folder portion of the path to move the file. Press Enter or leave the field to save, or press Escape to cancel. A move updates relative links and wikilinks in `.md` and `.markdown` files in the same local transaction. Plain `.txt` files keep their original contents.
- Type `/` at the start of a line for Markdown commands. The editor supports list continuation, task checkboxes, headings, bold, italic, undo/redo, and syntax highlighting in fenced code blocks with a language tag. Move the cursor inside a task marker to edit the brackets as text. Click an inline image, horizontal rule or blockquote to reveal its Markdown. External links open in a new tab. Alt-click a link or move the cursor inside it to edit its source.
- Click a table cell to edit its value. Tab and Shift-Tab move between cells. Enter finishes an edit and Escape restores the previous value. The note stays in Markdown format.
- Use `![description](photo.jpg)` or `![[photo.jpg]]` for vault images. Remote HTTPS images load directly from their host without a referrer.
- Link notes with `[[Untitled]]`, `[[Journal/Untitled]]`, or `[[Untitled|custom label]]`. Type `[[` to see file suggestions with their folders. Use the arrow keys and Enter to choose a file. Type `![[` for image suggestions. Use Cmd/Ctrl-F to find text in a note and expand the arrow beside the search box to replace text. Use Cmd/Ctrl-K to search filenames, folder paths (including empty folders), and note text.
- When sync is connected, colored carets and highlights show where other users and devices are editing the same note. Each caret is labeled with the user and device.
- Open a synced file to see who last edited it. In **File history**, choose **Show changes** to compare an edit with the preceding version. Text comparisons show added and removed lines with one line of surrounding context. Binary files and large edits show a compact byte preview. Choose **Restore** on an older version to save its contents as a new edit at the file’s current path. Earlier versions stay available. Browsing and restoring versions requires a connection to the sync server.
- Use **Import files** for individual files and **Import folder** to preserve a directory tree and its relative links. After you confirm the browser’s file selection, the progress bar counts files processed locally. Sync progress appears separately. Image thumbnails appear in the file browser, sidebar and search results. Use **Link a file** in the editor to reference any vault file. Files imported through the editor are saved alongside the open note. Open linked files to preview images and PDFs or download the original bytes. If a Markdown file contains binary data or invalid UTF-8, use **Download file** to recover its original bytes.
- The browser stores files and sync-client metadata in separate IndexedDB stores. File content and its local revision commit together. An overlapping remote change preserves the unsaved editor draft and offers to retry, save a sibling copy, download the draft, or explicitly discard it. Undoing all local changes after a conflict loads the latest saved version. A note’s URL reopens it in the same browser workspace.

## Storage

The browser sets the workspace’s storage capacity. The sidebar shows estimated usage and quota for the entire site, including files, sync metadata, and the offline app. If the browser cannot provide an estimate, the sidebar shows the total size of workspace files.

IndexedDB enforces the quota when it commits a write. If a save fails, the previous file stays intact and the editor keeps the draft for retry. Creating or importing a file, or connecting a vault, requests persistent storage when the browser supports it. The browser decides whether to grant persistence. [WebKit storage policy](https://webkit.org/blog/14403/updates-to-storage-policy/)

## Verify

From `frontend/`, run the web checks. The browser suite uses isolated Chromium and WebKit profiles and a disposable local sync server.

```sh
npm run build -w vaultlink-web
npm run check -w vaultlink-web
npm run test -w vaultlink-web
(cd ../sync-server && cargo build --locked)
npx playwright install chromium webkit
npm run test:browser -w vaultlink-web
VAULTLINK_TEST_BROWSER=webkit npm run test:browser -w vaultlink-web
```
