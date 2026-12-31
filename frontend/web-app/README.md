# VaultLink web app

A local-first Svelte workspace for Markdown notes, photos, PDFs, and other vault files. Webpack bundles the app, editor, fonts, and offline shell.

## Run locally

Install mkcert (`brew install mkcert` on macOS). From the repository root, using Node 26, start the app and local sync server together.

```sh
scripts/bootstrap.sh
scripts/dev.sh
```

Open `https://localhost:5173` on the dev computer. On another device on the same Wi-Fi, open the HTTPS **On Your Network** address printed by webpack. Use `scripts/dev.sh --port 5174` to change the HTTPS port. Press Ctrl+C to stop both services. Restart the dev server if the computer's LAN address changes so the new address is included in the certificate.

In **Workspace settings**, the server URL defaults to the app's HTTPS address. Use vault `default` and a token from `sync-server/config-dev.yml`. Webpack forwards vault requests and WebSocket connections to the local sync server on port 3000. To run only the web app, use `npm run dev -w vaultlink-web` from `frontend/`. You can also enter the HTTPS URL of another VaultLink server.

Connecting includes existing local files in that vault. Pause sync in settings to continue working locally. VaultLink keeps one vault identity and one active editing tab per browser storage partition.

The focused VaultLink tab requests control over BroadcastChannel. The previous tab saves pending edits and stops sync before releasing the exclusive Web Lock. The new writer reloads local files and sync metadata from IndexedDB. Switching to an unrelated site leaves sync running. If saving fails, the original tab keeps the draft and the lock until you resolve the problem and switch tabs again.

### Trust the development certificate

On the dev computer, run `mkcert -install` once to trust the local certificate authority. For each additional device, transfer only the public certificate at `$(mkcert -CAROOT)/rootCA.pem` from the dev computer and install it as a trusted CA.

On iPhone or iPad, AirDrop `rootCA.pem`, install the downloaded profile in Settings, then enable full trust under **Settings → General → About → Certificate Trust Settings**. On Android, choose **Install a certificate → CA certificate** in Settings. [mkcert mobile setup](https://github.com/FiloSottile/mkcert#mobile-devices)

## Install and use offline

Open the [VaultLink server](../../docs/guide/server-setup.md) in your browser. It includes the web app, which caches the editor and other assets after the first online visit. The production build limits the required offline files to 16 requests and 1.5 MiB before compression. Fonts and icons are optional. The app downloads syntax highlighters as you use each language and keeps them for offline use until the next app update. You can edit code blocks even when the highlighter is unavailable. [Connect your vault and work offline](../../docs/guide/web-app.md)

To host the app separately, download `vaultlink-web.zip` from the [latest Forgejo release](https://git.schmelczer.dev/andras/vault-link/releases/latest) and serve the extracted files from the root of an HTTPS site. Serve `sw.js` and `index.html` with revalidation so updates reach installed clients. Include the app origin in the server's `cors_allowed_origins` list if an allowlist is configured.

On iPhone or iPad, open the app in Safari and choose **Share → Add to Home Screen**. Connect the vault inside the installed app. Safari and the installed app can use separate storage partitions. The app targets modern browsers with IndexedDB, Web Locks, and the APIs used by sync-client, including `AbortSignal.any`.

## Editing and files

- The workspace opens at the vault root. Each folder lists its subfolders and files together. Use **New note**, **New folder**, **Import files**, or **Import folder** in the directory where you want them. Click **VaultLink** in the sidebar or the home icon in a folder’s top bar to return to the root.
- **Files** shows when each file was last modified on this device and who last edited it according to sync. Each folder shows the same details for its most recently modified file, including files in subfolders. Empty folders have no timestamp. **Recently modified** sorts folders and files separately, with folders first.
- Drag files or whole folders from the list or sidebar tree onto a destination folder. You can also drag files from Starred or Recent. Drop an item on **VaultLink** or the home icon to move it to the root, or on a breadcrumb to move it to a parent folder.
- Select files with the checkboxes or Cmd/Ctrl-click. Shift-click extends the range. Cmd/Ctrl-A selects all files in the current filtered list. Drag the selection to a folder, or use the selection bar to move, star, download or delete it. Multiple files download as one ZIP archive. Escape clears the selection.
- For **Quick Look**, focus a file and press Space, or choose Quick Look from its menu. Use the arrow keys to preview adjacent files. Press Space or Escape to close the preview. Markdown previews are read-only.
- Click **Undo** in the notification within 15 seconds to reverse the latest move, rename, deletion, star change, duplication, folder creation or file browser import. Undo checks for changes and naming conflicts first. Closing the tab or handing control to another tab clears the notification. Changes to files sync as usual.
- Right-click a file or folder, press Shift-F10 on a focused item, or tap the three dots in the file list for actions. **Copy link** copies a URL for this browser workspace.
- Drag the sidebar divider to resize it, or focus it and use the arrow keys. Double-click the divider or press Enter to restore its default width.
- In **Workspace settings → Appearance**, **System** follows your device’s theme by default. Choose **Light** or **Dark** to keep a fixed theme. Under **Editor layout**, a sample note updates as you adjust font size, line spacing and line width. The default line width is `80ch`, the width of 80 zeros in the editor font. The preview scales the width to fit the dialog. The browser remembers these choices.
- In the left sidebar, click a folder’s chevron to expand or collapse it. Use **Expand all folders** and **Collapse all folders** beside **Workspace** to change the whole tree. Select a folder name to browse its contents or a file name to open it. Use **Show more in tree** for longer lists. On a small screen, open the tree with **Toggle navigation**.
- Inside a folder, use **Rename or move folder** to change its name or parent, or **Delete folder** to remove it and its contents. Empty folders you create stay on this device. Their files and paths sync to the connected vault. A synced path sets the capitalization of matching empty folders on this device. If a file or folder changes while its delete dialog is open, review the changes and open the dialog again.
- Start a note with **New note**. Include folders in its name, for example `Journal/Monday`. Click or tap the title or the last breadcrumb to edit the filename. The folder and extension stay the same.
- Use the pencil beside a folder in the top bar to change that part of the open file’s path. Changing `Journal` to `Archive` in `Journal/Trips/Monday` moves only that file to `Archive/Trips/Monday`. Select a folder name to open it. Press Enter or leave an edit field to save, or press Escape to cancel.
- To edit the full path, choose **Rename** from the file menu. A move updates relative links and wikilinks in `.md` and `.markdown` files in the same local transaction. Plain `.txt` files keep their original contents.
- Type `/` at the start of a line for Markdown commands. The editor supports list continuation, task checkboxes, headings, bold, italic, undo/redo, and syntax highlighting in fenced code blocks with a language tag. Move the cursor inside a task marker to edit the brackets as text. Click an inline image, horizontal rule or blockquote to reveal its Markdown. External links open in a new tab. Alt-click a link or move the cursor inside it to edit its source.
- Select text for a floating formatting toolbar. Use the chevron alongside a heading to hide or reveal its section. Collapsing a section leaves its text in the note.
- Insert a Markdown table with the table icon or `/Table`. You can also paste a rectangular spreadsheet selection onto an empty line. The first row becomes the header. Paste into a cell to fill several rows or columns, starting at that cell.
- Click a table cell to edit its value. Tab and Shift-Tab move between cells. Enter finishes an edit and Escape restores the previous value. Use the controls above the table to insert or remove a row or column and change alignment. Drag the header dividers to resize columns. Double-click a divider to reset widths. Column widths are saved in this browser by note and table position.
- Use `![description](photo.jpg)` or `![[photo.jpg]]` for vault images. Drag the bottom-right corner to resize an image, or use the arrow keys on the handle. Double-click the handle to reset it. The editor saves the width in the Markdown link, for example `![[photo.jpg|320]]`. Use the expand button to see the full image. Remote HTTPS images load directly from their host without a referrer.
- Link notes with `[[Untitled]]`, `[[Journal/Untitled]]`, or `[[Untitled|custom label]]`. Type `[[` to see file suggestions with their folders. Use the arrow keys and Enter to choose a file. Type `![[` for image suggestions. Use Cmd/Ctrl-F to find text in a note and expand the arrow beside the search box to replace text. Use Cmd/Ctrl-K to search filenames, folder paths (including empty folders), and note text.
- **Backlinks** lists notes that link to the open file. Click an unresolved wikilink to create a new note in the same folder, or specify a folder in the link. If the title matches multiple files, add a folder to select the intended one.
- Click the sync indicator to review pending uploads, downloads, errors and recent file activity. Use **Sync now** to request another sync.
- When sync is connected, colored carets and highlights show where other users and devices are editing the same note. Each caret is labeled with the user and device.
- Open a synced file to see who last edited it. In **File history**, choose **Show changes** to compare an edit with the preceding version. Text comparisons show added and removed lines with one line of surrounding context. Binary files and large edits show a compact byte preview. Choose **Restore** on an older version to save its contents as a new edit at the file’s current path. Earlier versions stay available. Browsing and restoring versions requires a connection to the sync server.
- Use **Import files** for individual files and **Import folder** to preserve a directory tree and its relative links. After you confirm the browser’s file selection, the progress bar counts files processed locally. Sync progress appears separately. Image thumbnails appear in the file browser, sidebar and search results. Use **Link a file** in the editor to reference any vault file. Files imported through the editor are saved alongside the open note. Open linked files to preview images and PDFs or download the original bytes. If a Markdown file contains binary data or invalid UTF-8, use **Download file** to recover its original bytes.
- The browser stores files and sync-client metadata in separate IndexedDB stores. File content and its local revision commit together. An overlapping remote change preserves the unsaved editor draft and offers to retry, save a sibling copy, download the draft, or explicitly discard it. Undoing all local changes after a conflict loads the latest saved version. A note’s URL reopens it in the same browser workspace.

## Properties and folder tables

Use **Add property** above a Markdown note to add text, numbers, checkboxes, dates, single choices or multiple choices. Select a property's name to rename it or change its type. Use an external editor for nested YAML. If the app can't parse the frontmatter, it shows the full note so you can fix the YAML. Choose **Show properties** after making the correction.

1. Open a folder and choose **View as table**. Each Markdown note directly in that folder becomes a row. Opening the table leaves the files untouched.
2. Edit a cell to update that property in the note. Select a row name to edit the page in a side panel. **New row** creates a Markdown file. Click a column heading to sort, then click again to reverse the order.
3. Use **Columns** to add, hide, reorder or configure columns. Hiding a column keeps its values in the notes. Use **Filter** to combine conditions. The search box temporarily narrows the results.
4. Choose **Save view** to create a `.base` file in the folder. Open it from the file list to return to the saved filters, sort and columns. Use **Save changes** to update the view or **Save as** to create another one. Cell edits save independently of the view.

Properties use ordinary YAML values. When a value alone cannot express a type or its choices, a `# vaultlink:` comment immediately above the key records the hint. For Markdown tables, `.base` files support folder and extension filters, simple comparisons and one sort key. A saved view can include extra `vaultlinkColumns` settings for property types and choices. Imported definitions that cannot be reproduced exactly offer **Save as** to preserve the original. The web app does not support formulas, grouping or other layouts.

The property index stays in memory. Notes and views sync as files, with the same conflict handling as other vault files. Concurrent edits to the same property can merge as text. Review unexpected values in file history.

## Storage

The browser sets the workspace’s storage capacity. The sidebar shows estimated usage and quota for the entire site, including files, sync metadata, and the offline app. If the browser cannot provide an estimate, the sidebar shows the total size of workspace files.

IndexedDB enforces the quota when it commits a write. If a save fails, the previous file stays intact and the editor keeps the draft for retry. Creating or importing a file, or connecting a vault, requests persistent storage when the browser supports it. The browser decides whether to grant persistence. [WebKit storage policy](https://webkit.org/blog/14403/updates-to-storage-policy/)

## Verify

From the repository root, run `scripts/check-browser.sh` to test the web app in isolated Chromium and WebKit profiles with a disposable local sync server. For the workspace checks and unit tests, run `npm run check -w vaultlink-web` and `npm run test -w vaultlink-web` from `frontend/`.
