# VaultLink web app

A local-first Svelte workspace for Markdown notes, photos, PDFs, and other vault files. Webpack bundles the app, editor, fonts, and offline shell.

## Run locally

Install mkcert (`brew install mkcert` on macOS). From the repository root, using Node 25, start the app and local sync server together.

```sh
npm ci --prefix frontend
scripts/dev.sh
```

Open `https://localhost:5173` on the dev computer. On another device on the same Wi-Fi, open the HTTPS **On Your Network** address printed by webpack. Restart the dev server if the computer's LAN address changes so the new address is included in the certificate.

In **Workspace settings**, the server URL defaults to the app's HTTPS address. Use vault `default` and a token from `sync-server/config-e2e.yml`. Webpack forwards vault requests and WebSocket connections to the local sync server on port 3000. To run only the web app, use `npm run dev -w vaultlink-web` from `frontend/`. You can also enter the HTTPS URL of another VaultLink API v5 server.

Connecting includes existing local files in that vault. Pause sync in settings to continue working locally. VaultLink keeps one vault identity and one active editing tab per browser storage partition.

### Trust the development certificate

On the dev computer, run `mkcert -install` once to trust the local certificate authority. For each additional device, transfer only the public certificate at `$(mkcert -CAROOT)/rootCA.pem` from the dev computer and install it as a trusted CA.

On iPhone or iPad, AirDrop `rootCA.pem`, install the downloaded profile in Settings, then enable full trust under **Settings → General → About → Certificate Trust Settings**. On Android, choose **Install a certificate → CA certificate** in Settings. [mkcert mobile setup](https://github.com/FiloSottile/mkcert#mobile-devices)

## Install and use offline

```sh
npm run build -w vaultlink-web
```

Serve the contents of `web-app/dist/` from a directory on an HTTPS static host, or use localhost. The production build precaches its own assets after the first online visit. Serve `sw.js` and `index.html` with revalidation so updates reach installed clients. When hosting separately from the sync server, include the app origin in the server's `cors_allowed_origins` list if an allowlist is configured.

On iPhone or iPad, open the app in Safari and choose **Share → Add to Home Screen**. Connect the vault inside the installed app. Safari and the installed app can use separate storage partitions. The app targets modern browsers with IndexedDB, Web Locks, and the APIs used by sync-client, including `AbortSignal.any`.

## Editing and files

- Start a note with **New note**. Include folders in its name, for example `Journal/Monday`. Use the pencil next to the title to rename or move a file.
- Type `/` at the start of a line for Markdown commands. The editor supports list continuation, task checkboxes, headings, bold, italic, undo/redo, and find within a note. Use Cmd/Ctrl-K to search filenames, folders, and note text.
- Import notes and attachments through **Import files**. The editor’s paperclip inserts a relative Markdown link to an existing or newly imported file. Open linked files to preview images and PDFs or download the original bytes.
- The browser stores files and sync-client metadata in separate IndexedDB stores. File content and its local revision commit together. An overlapping remote change preserves the unsaved editor draft and offers to save a copy or download it.

## Storage

The browser sets the workspace’s storage capacity. The sidebar shows estimated usage and quota for the entire site, including files, sync metadata, and the offline app. If the browser cannot provide an estimate, the sidebar shows the total size of workspace files.

Before writing a new or growing file, the app compares the additional bytes to the space remaining according to `navigator.storage.estimate()`. If the estimate is unavailable, it attempts the IndexedDB write. Actual free space may change between the check and the write. The editor reports a failed save and retains the draft. Creating or importing a file, or connecting a vault, requests persistent storage when the browser supports it. The browser decides whether to grant persistence. [WebKit storage policy](https://webkit.org/blog/14403/updates-to-storage-policy/)

## Verify

From `frontend/`, build first to generate sync-client’s browser bundle and declarations.

```sh
npm run build -w vaultlink-web
npm run check -w vaultlink-web
npm run test -w vaultlink-web
```
