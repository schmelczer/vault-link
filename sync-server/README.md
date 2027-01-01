# Sync server

For binaries, Docker platforms, and memory settings, see the
[Raspberry Pi setup instructions](../docs/guide/server-setup.md#raspberry-pi).

## Code layout

Each HTTP route has a handler in `src/server/endpoints/`. `src/app_state.rs`
wires the router to storage, presence, access checks, and shutdown. The `VaultContext`
extractor runs first on protected HTTP routes. It and the WebSocket handshake
use the same access policy in
`src/access.rs` and map its outcomes to their respective protocols.

The [document PUT handler](src/server/endpoints/put_document.rs) uses a
[multipart extractor](src/server/endpoints/put_document/multipart.rs) to
acquire a transfer permit, parse metadata and verify the file digest.
[Content staging](src/vault/content.rs) streams the file into an anonymous
file on the database volume before taking a writer lock.

[Document updates](src/vault/update.rs) validate the requested action and
compute the retry fingerprint from the document ID, parent version, path
and verified file digest. A queued writer checks for retries and conflicts
before waiting and rechecks preconditions inside the write transaction.
The version, chunks, event and receipt commit together. Only then does the
writer publish the new vault head. New WebSocket sessions feed their
initial database read into the same monotonic notification channel.

`src/storage.rs` manages per-vault SQLite pools. Reads and writes live in
`src/storage/queries.rs` and `src/storage/mutations.rs`. SQLx initializes new
vaults from `src/storage/migrations/` and verifies the checksum on reopen.
`src/vault/document.rs` defines shared document metadata and snapshots.
The identifier and portable-path rules live in `src/vault/ids.rs` and
`src/utils/portable_path.rs`.

HTTP payloads and WebSocket messages live in `src/protocol/`.
`src/presence.rs` manages connection admission, change notifications, and
cursor presence for each vault. After the handshake, `SocketSession` in
`src/server/websocket.rs` drives each socket's keepalive and cursor expiry.
Dropping its `AuthenticatedConnection` releases the slot and clears its
presence.

Run `cargo fmt --check`, `cargo clippy --locked --all-targets --all-features -- -D warnings`,
and `cargo test --locked` in this package. Run `bash scripts/update-api-types.sh`
at the repository root to regenerate the client protocol types and Unicode
tables. The server and client tests use the same cases in
`src/utils/portable_path/collisions.json`. Check existing database keys for
compatibility before changing the Rust toolchain or Unicode tables.

## Sync fault and recovery tests

From the repository root, run the pull request scenarios against the latest server with Node 26 and a Linux Docker engine using cgroup v2.

```sh
export SYNC_FUZZ_IMAGE=git.schmelczer.dev/andras/vault-link:latest
docker pull "$SYNC_FUZZ_IMAGE"

npm ci --prefix frontend -w sync-client -w local-client-cli -w sync-fuzz
npm --prefix frontend run build -w sync-client
node frontend/sync-fuzz/run.ts --corpus --races --cases 4
```

The suite runs the release server with a 32,000,000-byte peak memory budget and checks concurrent writes, retries, and recovery from interrupted filesystem and SQLite operations. The [fuzz harness guide](../frontend/sync-fuzz/README.md) covers dependencies, deterministic seeds, the nightly crash sweep, and replaying traces.

### Historical load measurements

The earlier load benchmark used eight clients editing 128 files on one CPU, with swap disabled and a 30,000,000-byte container limit. Each trial ran for at least 30 seconds and committed at least 40 MiB of versions before a forced restart and recovery check.

These measurements used sync-server 0.14.0 on Linux arm64 in Colima on an
Apple M5 (Docker 29.2.1, one CPU quota). Peak memory includes recovery.

| Clients | Binary file | SQLite connections per vault |      Runs | Mixed requests/s | Highest operation p95 | Peak memory |
| ------: | ----------: | ---------------------------: | --------: | ---------------: | --------------------: | ----------: |
|       8 |      64 KiB |                           12 |  3 × 30 s |      1,551–1,574 |               42.7 ms |    30.15 MB |
|       8 |      64 KiB |                           12 | 1 × 180 s |            1,280 |               43.6 ms |    30.15 MB |
|      12 |     256 KiB |                            2 |  3 × 30 s |      1,036–1,195 |               46.6 ms |    30.35 MB |

All seven runs in the table passed the performance and recovery checks with zero OOM events.
The 180-second run committed 1.48 GB of document versions and recovered all
78,123 acknowledged mutations. Its slowest request took 1.39 s.

With the former 12-connection SQLite pool, the kernel OOM-killed the server in both trials
of the 12-client, 256 KiB workload under the 30 MB container limit. Both
coincided with the image's first health check. The two-connection profile in the table used the same memory limit.

## API v11

Use a fresh database and client checkpoints for API v11. There is no migration.
Clients require an exact API version match. Each snapshot document and history
entry includes a SHA-256 `contentHash` and a byte count in `contentSize`.
Downloads require a checkpoint, including restores and merge bases.

All routes below are relative to `/vaults/:vault_id`. Data routes require bearer
authentication. The public `GET /config` reports the server version, API version,
mergeable extensions, cursor refresh interval in milliseconds (`cursorHeartbeatMs`),
and whether the token grants access to the vault. The
WebSocket authenticates its first message.

| Endpoint                                                                    | Purpose                                                                              |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `GET /vault-snapshot`                                                       | Read all live documents and `stateTag` (`ETag` / `If-None-Match` → `304`).           |
| `GET /trash?page_size=S`                                                    | List recent deletions, newest first. Use `&before=N` for older entries.              |
| `PUT /documents/:document_id`                                               | Atomically create, edit, rename, or delete a document against its `parentVersionId`. |
| `GET /documents/:document_id/history?page_size=S`                           | Read version metadata. `S` is required (1–256). Add `&before=N` for older versions.  |
| `GET /documents/:document_id/upload-status?requestId=ID&baseStateTag=TAG`   | Check whether a request committed by the given checkpoint.                           |
| `POST /documents/:document_id/upload-status?requestId=ID&baseStateTag=TAG`  | Confirm a committed upload or permanently cancel the request ID.                     |
| `GET /documents/:document_id/versions/:version_id/content?baseStateTag=TAG` | Read the content version covered by this checkpoint.                                 |
| `GET /ws`                                                                   | Receive vault-change hints and ephemeral cursor positions.                           |

Document IDs and request IDs use lowercase, hyphenated UUIDs in the `8-4-4-4-12`
format.

### Restoring a deleted file

Request `GET /trash?page_size=20` with a page size between 1 and 256. The response
includes `documents`, `totalCount`, `totalBytes`, `retentionDays` and `nextBefore`.
Pass a non-null `nextBefore` as `before` to read the next page. Totals cover all
recoverable files in this vault. Each entry records the path at deletion, the
deleting user and device, the deletion time, and the last content version.

To restore an entry, choose a **fresh** document UUID. Send a metadata-only
`PUT /documents/:document_id` with a new `requestId`, the restoring `deviceId`,
`parentVersionId: null`, the entry’s `stateTag` as `baseStateTag` and its
`deletedVersion` as `restoreFrom`. Set `path` to the original path or a new
destination. If the path is occupied, the entry has expired or another
client restored it first, the server returns `Conflict`. Retry a lost response
using the same document ID and request ID.

Restoring creates a new document and removes the recycle bin entry atomically.
The new version reads the original immutable chunks. Earlier versions remain
available under the old document ID. The server stops offering restores after
`server.trash_retention_days` days (default 30, zero disables the bin) and
removes expired entries on the next deletion. Expiry preserves version history.

### Downloading a version

Use the snapshot's `stateTag` for live files or the history entry's own
`stateTag` for historical versions. URL-encode the value of `baseStateTag`.
The server checks the tag and reads bytes in one SQLite transaction. It
accepts any checkpoint in the current history at or after the requested
version. A missing tag returns HTTP 400. A stale or earlier tag returns
HTTP 409 (`HistoryReset`). Refresh the snapshot or history before retrying,
since a restore can assign the same numeric version to different bytes.

### Recovering a lost upload response

Send `POST` to `upload-status` with the original `requestId` and the snapshot's
`stateTag` as `baseStateTag`. The server serializes this decision with the
final write of a `PUT`. The response contains two fields.

- `version` is the event version committed by that request for this document,
  even after later edits or deletion. A `null` version means the server has
  cancelled the request. A delayed `PUT` with that ID now returns `Conflict`.
- `hasHistory` is true if any upload created this document by the checkpoint.
  If the document is missing from the snapshot, this distinguishes a deleted
  document from an unused ID.

If the request committed after the checkpoint, HTTP 204 asks the client to
refresh the snapshot and try again. An invalidated checkpoint returns HTTP 409
(`HistoryReset`). Cancellation stores the ID in the vault without advancing its
event history. Use `GET` for read-only inspection at a checkpoint. A `null`
version from `GET` leaves the request free to commit later.

Creates, edits, renames and deletions use the same lookup. The server
records the document ID on every event and checks it against the URL.

### Unified document updates

`PUT /documents/:document_id` accepts `multipart/form-data`. Each request
commits one document update atomically. Send each field at most once, in
any order. The server rejects unknown fields.

The required `metadata` field contains up to 16 KiB of UTF-8 JSON.
Include a nonblank `deviceId` string on every update. The server records it
with each new content version and preserves the original ID on retries.

```json
{
  "requestId": "2e3ac3fe-a8d2-49ef-bdba-30ab5b7336f1",
  "deviceId": "laptop",
  "parentVersionId": null,
  "baseStateTag": "0:empty",
  "path": "notes/hello.md"
}
```

| Operation                    | `parentVersionId` | `path`      | `file`     | `sha256`   |
| ---------------------------- | ----------------- | ----------- | ---------- | ---------- |
| Create                       | `null`            | New path    | File bytes | Hex digest |
| Edit, optionally with rename | Current version   | Target path | File bytes | Hex digest |
| Rename                       | Current version   | New path    | Omitted    | Omitted    |
| Delete                       | Current version   | `null`      | Omitted    | Omitted    |
| Restore with `restoreFrom`   | `null`            | New path    | Omitted    | Omitted    |

Send the original bytes in `file` and their 64-character hexadecimal SHA-256
digest in `sha256`. Include both fields even for a zero-byte file. Only
`metadata.path` determines the destination. Failed or incomplete transfers
publish no version. A rename advances `version` and keeps `contentVersion`,
`contentSize` and `contentHash` unchanged. Both `path` and `parentVersionId` are required,
even when null. Omitting either returns HTTP 422.

Send the `stateTag` from the snapshot or acknowledgement used to prepare the operation
as `baseStateTag`. The server checks that this checkpoint belongs to its history
and covers the parent version. Unrelated commits after the checkpoint can proceed
concurrently. A stale checkpoint returns `Conflict` before any change is committed.

Paths use `/` and must be NFC. Each component may contain up to 255 UTF-8 bytes.
Alias checks decompose each segment to NFD, apply Unicode lowercase and uppercase
in sequence, then normalize to NFC. Invalid path syntax, Windows-reserved
filenames, and top-level `.vault-link-sync` (and aliases) return HTTP 400
(`ClientError`). Collisions against live server paths return HTTP 200 with
`{ type: "Conflict", headEventId }` so clients can pull a fresh snapshot and
reconcile.

### Concurrent updates, snapshots, and retries

`PUT /documents/:document_id` returns `Accepted` or `Deleted` with the new
`stateTag`, or `Conflict { headEventId }` on a stale checkpoint, parent mismatch,
or path collision. The server stores each accepted request's UUID and payload
fingerprint in `events` so it can recognize retries after a restart.
Reusing a request ID with a different payload or operation returns HTTP 400
(`ClientError`).

An exact retry of a create, edit, or rename returns the original `Accepted`
response while that version is current for the document. A later edit, rename,
or deletion of the same document makes the retry return `Conflict` with the
current vault head. To find out whether the original upload committed, fetch a
fresh snapshot and [check `upload-status`](#recovering-a-lost-upload-response).
An exact delete retry returns the original `Deleted` response.

`GET /vault-snapshot` returns `ETag: "<stateTag>"` (either `0:empty` or
`<headEventId>:<eventToken>`). Sending `If-None-Match` with the current tag
returns `304 Not Modified` with an empty body without scanning documents.

## Ordering and recovery

Every accepted mutation appends one event in the same SQLite write transaction as
its state. Event IDs are contiguous safe JavaScript integers; document versions
and content versions are the event IDs that created them.

WebSocket server messages are `{type: "vaultChanged", headEventId}` hints,
`{type: "pong"}` keepalive replies, and ephemeral `cursorPositions` updates;
clients may send `{type: "ping"}` and `{type: "cursorPositions", ...}`.
Each cursor entry contains `documentId`, `vaultUpdateId` and `cursors`.
Receivers resolve the path locally. A null `vaultUpdateId` marks a selection
whose offsets may be stale.

Authenticated sockets for one vault share an in-memory hub that advances on
every committed mutation. Each socket receives a cursor snapshot only when
the visible set of other clients' cursors changes. Each connection receives an initial `vaultChanged`
hint carrying the vault's current `headEventId`, expires its own cursors after
`server.cursor_timeout` without a cursor update, and sends periodic WebSocket pings to reap half-open
connections.

Send the last observed checkpoint as `GET /vault-snapshot?baseStateTag=<tag>`.
A full response includes `historyReset` when the request supplies a checkpoint.
A value of `true` means the checkpoint is absent from the current history. The
client reconciles with the restored snapshot even when its head has advanced
past the old head. Each event's random token distinguishes reused event numbers.

## Vault names and database files

Vault names and configured allowlists are trimmed and lowercased consistently.
Empty names, `.` and `..`, path separators, and control characters are rejected.
Other Unicode spellings remain distinct identities, including composed and
decomposed characters.

Databases use `vaults/<sha256-of-normalized-vault-name>.sqlite` underneath
`database.databases_directory_path`. SQLite uses WAL, `synchronous=FULL`,
`fullfsync`, and foreign keys. Versions store their byte length in
`documents` and up to 64 KiB per row in `document_chunks`. Downloads read one
chunk at a time.
The live state is indexed in `current_documents`.

Only one server can use a database directory. At startup the server acquires
an exclusive OS lock on `vaults/.server.lock` for the lifetime of the process.
The file stays in place after exit. The OS releases the lock even after a crash.
Leave the lock file in place and use a filesystem that supports file locking.

For a running server, we recommend a [read-only Btrfs snapshot](../docs/config/server.md#back-up-the-server)
of the entire data subvolume. You can also use SQLite's online backup API for
a single vault. Stop the server before copying live database files directly
or restoring a backup.

## Transfer limits

Uploads have no file size limit by default. To set a limit in MiB, set
`server.max_body_size_mb` to a positive integer. The whole request may use
up to 64 KiB more for metadata and multipart framing.

`server.max_concurrent_transfers` (default `1`) limits the total number
of simultaneous uploads and downloads across all vaults. Each vault uses up
to two SQLite connections by default. Allow disk space for staging, SQLite
history and its write-ahead log.

## Configuration and logging

Pass the config file path as the single positional CLI argument or set
`VAULT_LINK_CONFIG`. The default is `config.yml`. On first start, the server
writes generated admin credentials to a private temporary file (`0600` on Unix),
syncs it, and publishes it atomically without clobbering a concurrently created
file. Unknown configuration fields are rejected on startup.

Docker runs `curl` against `http://localhost:3000/vaults/healthcheck/config`
every 30 seconds and expects HTTP 200. If the server listens on a different
address inside the container, [override the health check](../docs/guide/server-setup.md#start-with-docker).

The standalone default for `server.host` is `127.0.0.1`. The Docker image sets
`VAULT_LINK_DEFAULT_HOST=0.0.0.0` so published ports work on first start. An
explicit `server.host` in the config takes precedence. IPv6 addresses work with or
without brackets. Tokens must be nonempty printable ASCII with no leading or
trailing whitespace so they can be sent in HTTP headers.

```yaml
database:
  databases_directory_path: databases
  max_connections_per_vault: 2
server:
  cursor_timeout: 1m
  host: 127.0.0.1
  port: 3000
  max_concurrent_transfers: 1
  max_clients_per_vault: 256
  trash_retention_days: 30
  response_timeout: 30m
  websocket_timeout: 10s
  cors_allowed_origins:
    - "*"
  mergeable_file_extensions:
    - md
    - markdown
    - txt
users:
  - name: admin
    token: your-secret-token
  - name: alice
    token: alice-token
    allowed_vaults:
      - personal
      - shared
```

Each vault's SQLite pool can open up to `database.max_connections_per_vault`
connections (at least one). Durations accept units such as `250ms`, `5s`, or
`1m`. The HTTP response deadline is `server.response_timeout`.

`server.websocket_timeout` (default `10s`) sets the time allowed for the first
authentication message after upgrade and for each WebSocket write. The server
sends keepalive pings at this same interval and closes the socket if it receives
no frame by the next ping.

`server.cursor_timeout` sets how long a device's cursors remain visible
without an update. It defaults to one minute.

Omitted `allowed_vaults` grants access to all vaults. Set
`server.cors_allowed_origins: []` to disable cross-origin browser access; CORS
methods (`GET`, `PUT`) and protocol headers are fixed. The WebSocket upgrade
checks browser origins too. When terminating TLS at a reverse proxy, include
the public browser origin in the allowlist. Native clients can omit `Origin`.

Incoming WebSocket messages are limited to 64 KiB. A cursor update may contain
up to 128 documents and 1,024 cursor spans. The server rate-limits updates per
connection. API v11 identifies documents by ID. Each receiver looks up the
current local path. Upgrade the server and clients together.

Logs are written to `stderr` (respecting `NO_COLOR` and terminal detection).
Control verbosity via `RUST_LOG` (default `info`, e.g. `RUST_LOG=sync_server=debug`).
