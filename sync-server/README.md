# Sync server

## Code layout

HTTP handlers live in `src/server/endpoints/`. Content and manifest writes check
for an already accepted request, validate the parent version, write the new event
and data in one transaction, then commit before notifying connected clients.
`endpoints/utils.rs` shares request fingerprinting, replay checks, and commit/notify
ordering. Infrastructure errors convert to `SyncServerError`; validation chooses
client, authentication, or missing-resource errors explicitly.

`app_state/database.rs` manages per-vault connection pools. Its `queries`,
`mutations`, and `history` modules own data reads, writes, and history checkpoints.
`StoredDocumentVersion` describes database rows; the API response models remain
separate. `utils/portable_path.rs` validates individual filenames and the manifest's
file/directory relationships.

The WebSocket endpoint authenticates once, registers a cursor session, and forwards
updates through `AuthenticatedConnection`. It separates durable-history checks,
client-message handling, and cursor filtering, and always removes the registered
session on exit. `app_state/cursors.rs` retains and expires cursor presence.

Run `cargo fmt --check`, `cargo clippy --all-targets`, and `cargo test` in this
package. The Rust protocol models generate the client's `services/types/` files.

## API v4

The server is a compare-and-swap store. Content versions do not contain paths or
deletions. A separately versioned file manifest owns the namespace and membership.
The routes below are under `/vaults/:vault_id`. Data routes require bearer
authentication. The public `GET /config` reports the server version, API version,
mergeable extensions and whether the token can access the vault. The WebSocket
authenticates its first message. Browser clients can preflight GET and PUT with
`Authorization`, `Content-Type`, `Device-Id` and `X-Vault-Link-History`.

| Endpoint                                                   | Purpose                                                                                 |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `PUT /documents/:document_id`                              | CAS an immutable content version.                                                       |
| `GET /documents/:document_id/metadata`                     | Current version metadata and size without content bytes.                                |
| `GET /documents/:document_id`                              | Current content version, including base64 bytes.                                        |
| `GET /documents/:document_id/versions/:version_id/content` | Immutable raw bytes.                                                                    |
| `GET /file-manifest`                                       | Current file manifest.                                                                  |
| `PUT /file-manifest`                                       | CAS the complete file manifest.                                                         |
| `GET /vault-snapshot`                                      | File manifest, referenced content heads, and event watermark from one read transaction. |
| `GET /events-since?after=N`                                | One ordered page after N, with the page end and vault head.                              |
| `GET /ws`                                                  | Vault-change hints and ephemeral cursor positions.                                  |

A content push includes a `Device-Id` header and this JSON body:

```json
{
  "requestId": "2e3ac3fe-a8d2-49ef-bdba-30ab5b7336f1",
  "parentVersionId": null,
  "content": { "type": "Snapshot", "value": "aGVsbG8=" }
}
```

`parentVersionId: null` creates previously absent content using the UUID in the
URL. Subsequent pushes name its current version. `Diff` with a `value` array of
numbers/strings is also supported; the server only reconstructs the supplied
snapshot. File modification times are not part of the protocol. Paths and
`Delete` payloads are rejected.

A file manifest push is:

```json
{
  "requestId": "69e6a1ba-1f20-4d81-9ae2-e7812c321e65",
  "parentFileManifestId": 0,
  "entries": { "7534676e-b51a-42d6-8a62-e70a477f731d": "notes/hello.md" }
}
```

The initial empty file manifest has version 0. Upload a new document's content
first, then publish its ID in the file manifest. Removal from the file manifest
deletes membership; content updates never restore membership. Unreferenced
content remains readable.

File manifest versions are stored in `file_manifests`, with one row per
UUID-to-path mapping in `file_manifest_entries`. Each version has a header row
even when its entries are empty. Entries are unique by document ID and exact path
within a version; portable path validation also rejects aliases and directory
conflicts. Reads reconstruct the complete map, and vault snapshots join these
rows to the latest content versions. Event replay and retry acknowledgements are
also reconstructed from normalized content/manifest rows, without storing a
second complete map in the event table.

Both pushes return a tagged `Accepted` or `StaleBase` response. An accepted file
manifest response returns its assigned file manifest ID. A stale content response
includes metadata and byte length only; clients fetch immutable bytes after applying
their size and exclusion policy. A stale file manifest response includes the complete map.
Accepted requests store their unique request ID and fingerprint in the event row,
atomically with the version. Retrying the exact request reconstructs the original
`Accepted` response from that event before checking the current head, even after
later changes or a restart. Changing a payload while reusing its request ID is
rejected, including reuse across content and file manifest pushes. Session/device
identity is not part of the fingerprint.

File manifest validation rejects duplicate UUID keys (including aliases), missing
content, path aliases, inconsistent directory spelling, and file/ancestor
conflicts. Paths use `/`, NFC normalization, and portable Windows filename
restrictions without imposing a universal total-path byte limit. Alias comparison is NFC → Unicode uppercase →
NFC. `.vault-link-sync` and its aliases are reserved. The server never sanitizes
or allocates a replacement name.

## Ordering and recovery

Every accepted mutation appends one event in the same SQLite write transaction
as its state. Events also provide durable request tracking; there is no separate
receipt table. Event IDs are contiguous safe JavaScript integers;
content/file-manifest version IDs are the event IDs that created them. Rejected
requests and retries of accepted requests append no events. Timestamps never
determine event ordering.

WebSocket messages are `{type: "vaultChanged"}` hints. Authenticated sockets for
one vault share a checkpoint watcher. It reads the durable head on subscription,
after commit notifications, and every two seconds while subscribers remain. Each
connection receives an initial hint. The last disconnect releases the watcher.

Fetch `/events-since?after=N&page_size=S` from the last incorporated event ID.
The default page contains up to 64 events. Valid page sizes are 1 through 256.
The combined serialized event records have a 1 MiB budget, with the first
event always included when available, even for a larger manifest. Apply each
page and resume at `endEventId` until it equals that page's `headEventId`.
At the head the server returns an empty page with `endEventId == after`.

Invalid event parameters return HTTP 400 with `errorType: "InvalidEventQuery"`.
A cursor ahead of the vault head returns HTTP 409 with `errorType: "EventCursorAhead"`
and `X-Vault-Link-History-Mismatch: 1`. Rebootstrap from a snapshot and reconcile
pending local work. Application errors expose a stable `errorType`, a human-readable
`message`, and a `causes` array.

A fresh client reads `/vault-snapshot`, applies it durably, then replays after its
watermark. Successful protected HTTP responses include `X-Vault-Link-History`, containing
an event ID and a random event-incarnation token. Clients persist and echo this
checkpoint on later HTTP requests. This response header samples the head after the
handler finishes. Advance the replay cursor using the page or snapshot body.
The server returns HTTP 409 with `errorType: "ServerHistoryChanged"` and
`X-Vault-Link-History-Mismatch: 1` before executing a request whose checkpoint is
absent from the current database. Restored backups retain their original prefix;
new events get new tokens even when numeric IDs or request UUIDs are reused.
Restore databases while the server is stopped. Live replacement of open SQLite
files is not supported.
Cursor notifications are ephemeral and do not consume event IDs.
Cursor expiry and disconnect broadcast the remaining clients, including an empty
list when the last client leaves.

## Vault names and database files

Vault names and configured allowlists are trimmed and lowercased consistently.
Empty names, `.` and `..`, path separators, and control characters are rejected.
Other Unicode spellings remain distinct identities, including composed and
decomposed characters.

Databases use `vaults/<sha256-of-normalized-vault-name>.sqlite` underneath the
configured database directory. This prevents filesystem case and Unicode aliases
from sharing a database. This is the only supported storage layout; top-level
`<vault-name>.sqlite` files are not loaded or migrated. Back up the entire database
directory, including the `vaults` subdirectory.

Vault snapshots query metadata and byte lengths without loading document contents.

SQLite uses WAL, `synchronous=FULL`, and `fullfsync` where supported. On Unix, startup also
flushes database directory entries; the filesystem must support those durability
operations. Content, file manifests, and events (including request fingerprints)
are retained indefinitely.

The server advertises API version 4. Each vault runs the embedded SQLx migrations
from `src/app_state/database/migrations/` when its pool opens. This release ships
one bootstrap migration. Each vault opens independently, so a corrupt vault
can fail while healthy vaults continue serving requests.

### Backing up and restoring a vault

For a whole-server backup, stop the server and copy the complete configured
database directory, including the `vaults/` subdirectory and any SQLite sidecar
files. Keep the configuration file separately with the same protection as the
original credentials. For an online backup of an individual vault, use SQLite's
backup API to produce a standalone database image.

Before restoring, stop every server process using the affected database. Keep
a copy of the current directory. Restore a whole-directory backup into an empty
directory, or install a standalone vault image at its original hashed filename
with the previous database and its WAL/SHM sidecars moved aside together. Start
the server and check the vault through an authenticated snapshot request. Clients
with checkpoints on the retained prefix can continue. Clients with a checkpoint
on the discarded branch receive the recovery response described above.

## Upload limits

Diffs are limited to 10,000 items and reconstructed in one pass over Unicode
scalars on a blocking worker, before taking the SQLite writer transaction. The
transaction rechecks request identity and the parent version before committing.
Clients send a snapshot when an edit exceeds the diff-operation budget. Decoded
content and the encoded HTTP request are each bounded by `server.max_body_size_mb`.
The default is 512 MiB. Existing explicit limits continue to apply. A diff counts
Unicode scalars in its parent and UTF-8 bytes in its result. Any unconsumed tail
of the parent is omitted. Base64 increases snapshot body size by about one third.

## Configuration files

On first start, the server writes generated admin credentials to a private
temporary file, syncs it, and publishes it atomically without replacing a
concurrently created config. On Unix it also syncs the containing directory.
Existing YAML is read in place, preserving comments and permissions. Existing
configurations must explicitly supply `users.user_configs`; an empty list
disables authenticated access.
