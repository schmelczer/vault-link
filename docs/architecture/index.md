# Architecture

Every device edits its own files. The Obsidian plugin and the CLI share a sync client that compares those files with a vault on the server. The server commits each accepted change to SQLite, then tells connected devices which vault version is available.

## Client and server {#what-travels-over-the-network}

<figure class="arch-figure" aria-label="Client and server components and the two connections between them">
    <div class="arch-layer">
        <div class="arch-label">On each device</div>
        <div class="arch-pair">
            <div class="arch-node"><strong>Obsidian plugin</strong><span>Open editor and vault files</span></div>
            <div class="arch-node"><strong>CLI</strong><span>Watched folder on disk</span></div>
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

A sync pass checks the server snapshot, scans local files, applies remote changes and uploads outstanding local edits. All clients send new and edited files as raw bytes. The CLI streams these bytes, and the server stores them in 64 KiB chunks. Renames and deletions send no file bytes. The client saves its last vault snapshot and any pending request IDs so it can resume after a restart.

Vault API routes sit under `/vaults/{vault}`. The client checks API compatibility and access with `GET /config`. It sends a bearer token on data requests and authenticates its WebSocket with a token and device ID. Use HTTPS across a network. The server can read the vault contents.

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

The server checks the parent version and path before it commits the event and the new path together. After commit, it acknowledges the laptop's write and can notify every connected client over WebSocket.

A snapshot lists live document IDs, paths and versions. The client sends its last `stateTag` in `If-None-Match` and reuses its saved list on `304 Not Modified`. For file bytes, it requests `GET /documents/{id}/versions/{version}/content?baseStateTag={tag}`. The tag comes from the snapshot or a specific history entry. If a restore invalidates that checkpoint, the server returns HTTP 409 and the client refreshes its view before retrying.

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

<details>
<summary>Table columns and keys</summary>

| Table               | Columns                                                                                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `events`            | `event_id` (primary key), `event_token`, `request_id` (unique), `request_fingerprint`                                                                                  |
| `documents`         | `vault_update_id` (primary key, references `events.event_id`), `document_id`, `updated_date`, `user_id`, `device_id`, `content`                                        |
| `current_documents` | `document_id` (primary key), `path` and `path_key` (each unique), `version` (references `events.event_id`), `content_version` (references `documents.vault_update_id`) |

The latest event ID and its random token form the vault's `stateTag`. The request ID and fingerprint let the server recognise a retried write. Cursor updates expire in memory and leave the event ID unchanged.

</details>

## When two devices edit the same file

If another write has already changed the parent version, the server returns `Conflict`. The client fetches the current snapshot and reconciles again.

| Concurrent change                                           | Outcome                                                                                                                                                  |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Both devices edit mergeable text                            | The client automatically merges both edits into one file, including overlapping replacements. It uses an empty base when no shared version is available. |
| Both change a binary attachment or other non-mergeable file | The accepted version keeps its path. The local edit syncs as a conflict sibling, including on first sync when two versions share a path.                 |
| Two tracked files move to the same path                     | One gets a name containing `(conflict …)` so both files can sync.                                                                                        |

By default, `.md`, `.markdown`, and `.txt` files qualify for text merging if they contain UTF-8 text without null bytes. If the local, remote or common version exceeds 16 KiB, the client preserves concurrent edits in separate files. A clean update still replaces the original. [Configure mergeable extensions](../config/server#common-settings)

<style src="./diagrams.css"></style>
