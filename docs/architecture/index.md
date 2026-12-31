# Architecture

Every device edits its own files. The CLI and the web app share a sync client that compares those files with a vault on the server. The server commits each accepted change to SQLite, then tells connected devices which vault version is available.

## Client and server {#what-travels-over-the-network}

<figure class="arch-figure" aria-label="Client and server components and the two connections between them">
    <div class="arch-layer">
        <div class="arch-label">On each device</div>
        <div class="arch-pair">
            <div class="arch-node"><strong>CLI</strong><span>Vault files on disk</span></div>
            <div class="arch-node"><strong>Web app</strong><span>Workspace files in the browser</span></div>
        </div>
        <div class="arch-fork" aria-hidden="true"></div>
        <div class="arch-node arch-core"><strong>Shared sync client</strong><span>Scans local files, merges edits and remembers the last synced versions.</span></div>
    </div>
    <div class="arch-pair arch-wire">
        <div><b aria-hidden="true">↕︎</b><span><strong>HTTP</strong>Vault snapshots, file bytes and writes</span></div>
        <div><b aria-hidden="true">↕︎</b><span><strong>WebSocket</strong>Change notifications and cursors</span></div>
    </div>
    <div class="arch-layer arch-server">
        <div class="arch-label">VaultLink server · Rust</div>
        <div class="arch-pair">
            <div class="arch-node"><strong>Document API</strong><span>Reads and writes one SQLite database per vault.</span></div>
            <div class="arch-node"><strong>Presence hub</strong><span>Announces commits and relays cursor positions in memory.</span></div>
        </div>
    </div>
</figure>

A sync pass checks the server snapshot, scans local files, applies remote changes and uploads outstanding local edits. For new and edited files, clients send a multipart form with metadata, a SHA-256 digest and the file bytes. The CLI streams the file, and the server stores it in 64 KiB chunks. Renames and deletions send only metadata. The client saves its last vault snapshot and any pending request IDs so it can resume after a restart.

Every content version has a SHA-256 digest. Restores reference the original chunks and digest. Clients verify downloads against the advertised length and digest. When a client downloads a shared version to merge edits, it checks the digest recorded at the last sync.

Sync starts only after the server accepts the WebSocket handshake. If the connection fails or the server doesn't reply within 45 seconds, startup fails before the client scans or transfers files. If an established connection drops, the client reconnects and checks for changes when the connection returns. A disconnect doesn't change the configured polling interval.

The client retries temporary failures after the configured retry interval. Permanent failures, such as invalid credentials or an incompatible API version, stop automatic retries. If the server rejects an oversized upload (HTTP 413), the client continues with independent transfers and retries the file on the normal sync schedule.

Vault API routes sit under `/vaults/{vault}`. The client checks API compatibility and access with `GET /config`. It sends a bearer token on data requests and authenticates its WebSocket with a token and device ID. Use HTTPS across a network. The server can read the vault contents.

## Before the first sync

A preview compares local files with a server snapshot without changing files or starting sync. It applies the same ignore rules and size limits as sync. The results are an estimate because either copy can change before sync starts.

| Preview group      | What to expect                                                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Uploads            | Files found only on this device will be sent to the server.                                                                                                          |
| Downloads          | Files found only on the server will be copied to this device.                                                                                                        |
| Unchanged          | The local and server copies match.                                                                                                                                   |
| Text merges        | The client will combine the two notes using an empty starting document because there is no shared version yet. Rename one before syncing to keep the notes separate. |
| Conflicts          | VaultLink keeps both items. If a local file or folder occupies an incoming file's path, the local name gains `(conflict …)`.                                         |
| Possible conflicts | Both copies have the same size and exceed 16 KiB. The preview skips the byte comparison. Sync will keep separate copies only if the contents differ.                 |

Review [how VaultLink merges text](#when-two-devices-edit-the-same-file) before connecting. Overlapping edits can put both values on the same line, including in note properties.

## How a rename reaches another device

The vault's latest event, **41**, saved `draft.md`. Both devices have that copy. The laptop renames it to `plan.md`. The next scan finds one missing file and one new file with matching, non-empty content. The client keeps the document ID and saves a request ID for the rename.

<figure class="arch-figure arch-sequence" aria-label="Message sequence for a rename from laptop to phone">
    <div class="arch-actors" aria-hidden="true"><strong>Laptop</strong><strong>Server</strong><strong>Phone</strong></div>
    <ol class="arch-trace" role="list">
        <li class="arch-hop"><span class="visually-hidden">Laptop to server.</span><strong>Send the new path</strong><span><code>PUT /documents/{id}</code><br>Parent version 41</span></li>
        <li class="arch-commit"><strong>Server commits event 42</strong></li>
        <li class="arch-hop arch-right"><span class="visually-hidden">Server to phone.</span><strong>Announce the change</strong><span><code>vaultChanged</code> · head 42</span></li>
        <li class="arch-hop arch-right arch-back"><span class="visually-hidden">Phone to server.</span><strong>Request the file list</strong><span><code>GET /vault-snapshot</code></span></li>
        <li class="arch-hop arch-right"><span class="visually-hidden">Server to phone.</span><strong>Return the new path</strong><span><code>plan.md</code> · content 41</span></li>
    </ol>
    <figcaption>The phone moves its local copy. It already has the bytes for version 41. An offline phone picks up the same rename when it reconnects.</figcaption>
</figure>

The server checks the parent version and path before it commits the event and the new path together. After commit, it acknowledges the laptop's write and can notify every connected client over WebSocket. If the acknowledgement gets lost, the request ID and a fingerprint of the write let the server recognise a retry.

If a file disappears after a lost reply, the client can ask the server to verify the rename or deletion at a specific checkpoint with <code>GET /documents/{id}/upload-status</code>. The server checks the request ID, document, parent version and destination. If you undo an edit after a timeout, the file may already match the server while the earlier request could still arrive. The client shows “Awaiting server confirmation” until it can resolve that request against a later version.

The native JSON store saves changed rows in a checkpoint log between full snapshots. When moving or backing up client state, keep the JSON file and its <code>.log.0</code> and <code>.log.1</code> siblings together. The CLI stores its checkpoint in SQLite and the web app uses IndexedDB.

## What SQLite stores

A document ID follows a file across renames. An event ID counts changes across the entire vault. After the rename above, two references in the live row answer different questions.

<figure class="arch-figure arch-schema" aria-label="SQLite relationships for plan.md after the rename at event 42">
    <div class="arch-record arch-live">
        <div class="arch-label">One row per live file</div>
        <strong>current_documents</strong>
        <span>Same document ID · path <code>plan.md</code></span>
    </div>
    <div class="arch-pair arch-keys">
        <div><code>version = 42</code><span>Latest file change</span><span class="visually-hidden">References events.event_id.</span><b aria-hidden="true">↓</b></div>
        <div><code>content_version = 41</code><span>Latest file bytes</span><span class="visually-hidden">References documents.vault_update_id.</span><b aria-hidden="true">↓</b></div>
    </div>
    <div class="arch-pair">
        <div class="arch-record"><div class="arch-label">Committed changes</div><strong>events</strong><code>event_id = 42</code><span>Receipt for the rename.</span></div>
        <div class="arch-record"><div class="arch-label">Content history</div><strong>documents</strong><code>vault_update_id = 41</code><span>Bytes from the earlier save.</span></div>
    </div>
    <figcaption>The content row links back to the event that stored its bytes (<code>documents.vault_update_id</code> → <code>events.event_id</code>). Here, both are 41.</figcaption>
</figure>

Creating or editing a file adds a content row and sets both live version fields to the new event ID. Deleting it records an event and removes its live row. Earlier content versions remain available through the document history and content endpoints.

With the [recycle bin](../config/server#recycle-bin) enabled, the deletion transaction also saves the path, content version, time and author in `deleted_documents`. Restoring creates a new document ID and content version that reuse the original file chunks. The server removes the recycle bin entry in the same transaction.

## Why the vault needs a state tag

A snapshot lists live document IDs, paths and versions. Its `stateTag` pairs the latest event ID with a random token the server generates for that event. After the rename, the phone saves `42:<token>` with the list, even though the text of `plan.md` still comes from version **41**.

On the next `GET /vault-snapshot`, the phone uses the same tag to ask two questions.

- **Is the list still current?** If the tag in `If-None-Match` matches the latest event, the server returns `304 Not Modified` and the phone reuses its saved list.
- **Is the rename still in the vault's history?** If the list has changed, the server checks `baseStateTag` against the stored events. The phone can use the new list and keep its sync history as long as event 42 still has the same token.

Suppose you restore a backup taken at event **41**. The next edit can become event **42** again, but it gets a different token. The server returns a fresh snapshot with `historyReset` set to `true`. The phone rebuilds its sync metadata by comparing its local files with the restored vault.

The client also sends `baseStateTag` with writes and file downloads. For `GET /documents/{id}/versions/{version}/content?baseStateTag={tag}`, the tag comes from a snapshot or a history entry. If a restore invalidates the tag, the server rejects the download with HTTP 409 or the write with `Conflict`. The client refreshes its snapshot before retrying.

## When two devices edit the same file

After the rename, both devices have `plan.md` at version **42**. Its text, `Due Monday`, still comes from version **41**. The laptop changes the deadline to Tuesday and the phone changes it to Friday. Both start syncing before either sees the other's edit.

<figure class="arch-figure arch-sequence" aria-label="Message sequence for two edits to the same deadline">
    <div class="arch-actors" aria-hidden="true"><strong>Laptop</strong><strong>Server</strong><strong>Phone</strong></div>
    <ol class="arch-trace" role="list">
        <li class="arch-hop"><span class="visually-hidden">Laptop to server.</span><strong>Upload the edit</strong><span><code>Due Tuesday</code><br>Parent version 42</span></li>
        <li class="arch-commit"><strong>Server commits event 43</strong></li>
        <li class="arch-hop arch-right arch-back"><span class="visually-hidden">Phone to server.</span><strong>Upload the edit</strong><span><code>Due Friday</code><br>Parent version 42</span></li>
        <li class="arch-hop arch-right"><span class="visually-hidden">Server to phone.</span><strong>Reject the upload</strong><span><code>Conflict</code> · head 43</span></li>
        <li class="arch-hop arch-right arch-back"><span class="visually-hidden">Phone to server.</span><strong>Refresh the file list</strong><span><code>GET /vault-snapshot</code></span></li>
        <li class="arch-hop arch-right arch-back"><span class="visually-hidden">Phone to server.</span><strong>Check whether the upload committed</strong><span><code>GET /documents/{id}/upload-status</code></span></li>
        <li class="arch-hop arch-right arch-back"><span class="visually-hidden">Phone to server.</span><strong>Fetch both versions</strong><span>Latest text 43 · shared text 41</span></li>
        <li class="arch-hop arch-right arch-back"><span class="visually-hidden">Phone to server.</span><strong>Upload the merged text</strong><span><code>Due Friday Tuesday</code><br>Parent version 43</span></li>
        <li class="arch-commit"><strong>Server commits event 44</strong></li>
        <li class="arch-hop arch-back"><span class="visually-hidden">Server to laptop.</span><strong>Announce the change</strong><span><code>vaultChanged</code> · head 44</span></li>
    </ol>
    <figcaption>The phone compares both edits with <code>Due Monday</code> and keeps both replacements. The writers still need to agree on a deadline.</figcaption>
</figure>

The server returns `Conflict` without writing an event because the phone's parent version, 42, is out of date. If the phone sees version 43 in its first snapshot, it can merge the edits before uploading.

A retry can return `Conflict` even when the original upload succeeded. The reply may have been lost and another device may have edited the file before the retry. The phone checks the original request ID with `upload-status` to find out whether the upload committed. If it did, the phone uses the returned content version as the merge base.

In the diagram, the phone could skip this check because it's making its first attempt. The extra request keeps the client simple by letting it use the same recovery logic for first attempts and retries. Here, the upload didn't commit, so the merge base remains version **41**.

| Concurrent change                                           | Outcome                                                                                                                                                  |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Both devices edit mergeable text                            | The client automatically merges both edits into one file, including overlapping replacements. It uses an empty base when no shared version is available. |
| Both change a binary attachment or other non-mergeable file | The accepted version keeps its path. The local edit syncs as a conflict sibling, including on first sync when two versions share a path.                 |
| Two tracked files move to the same path                     | One gets a name containing `(conflict …)` so both files can sync.                                                                                        |
| A local folder blocks an incoming file or rename            | VaultLink renames the folder to `Name (conflict …)`, including any ignored files inside. The incoming file keeps its server path.                        |

When two edits change separate ranges inside one word, the client applies both changes to the original text once. For example, adding a prefix and a suffix to the same link target keeps the target intact.

By default, `.md`, `.markdown`, and `.txt` files qualify for text merging if they contain UTF-8 text without null bytes. If the local, remote or common version exceeds 16 KiB, the client preserves concurrent edits in separate files. The client also keeps separate copies if the merged result would exceed the configured file size limit or if repeated copies of the shared text make the order of two insertions ambiguous. A clean update still replaces the original. [Configure mergeable extensions](../config/server#common-settings)

## How a cursor reaches another device

You select `Friday` in `plan.md` on the phone. The `cursorPositions` message reaches the laptop over WebSocket while it's still downloading version **44**. In version **43**, the same offsets would highlight part of `Tuesday`.

<figure class="arch-figure arch-sequence" aria-label="Message sequence for a selection that arrives before the text it refers to">
    <div class="arch-actors" aria-hidden="true"><strong>Laptop</strong><strong>Server</strong><strong>Phone</strong></div>
    <ol class="arch-trace" role="list">
        <li class="arch-hop"><span class="visually-hidden">Laptop to server.</span><strong>Request the merged note</strong><span>HTTP · content 44</span></li>
        <li class="arch-hop arch-right arch-back"><span class="visually-hidden">Phone to server.</span><strong>Send the selection</strong><span>WebSocket · content 44<br>Start 4 · end 10</span></li>
        <li class="arch-hop arch-back"><span class="visually-hidden">Server to laptop.</span><strong>Relay the selection</strong><span>WebSocket · user name and device ID</span></li>
        <li class="arch-hop arch-back"><span class="visually-hidden">Server to laptop.</span><strong>Finish the download</strong><span>HTTP · content 44</span></li>
    </ol>
    <figcaption>The laptop holds the selection until it applies version 44. The web app then highlights <code>Friday</code> without waiting for the phone to send another update.</figcaption>
</figure>

The client matches cursors by document ID, so they follow a rename. A cursor with no selection has equal start and end offsets. The sender puts the content version in `vaultUpdateId`, or `null` if it has unsynced edits. The receiver treats the position as approximate if either copy has unsynced edits or its own copy is newer.

The server keeps cursors in memory and relays them to other devices in the same vault. Moving a cursor leaves the vault at event **44**. By default, the phone refreshes active cursors every 15 seconds and the server clears them on disconnect or after a minute without an update. For shorter timeouts, the server asks clients to refresh at half the timeout if that would be sooner. The receiver evaluates each document independently, so a new version of one note only delays the cursors in that note. [Configure the cursor timeout](../config/server#common-settings)

<style src="./diagrams.css"></style>
