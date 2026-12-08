# Sync server

For Raspberry Pi Zero 2 W binaries, Docker platforms, and memory settings, see the
[Raspberry Pi setup instructions](../docs/guide/server-setup.md#raspberry-pi-zero-2-w).

## Code layout

Each HTTP route has a handler in `src/server/endpoints/`. `src/app_state.rs`
wires the router to storage, presence, access checks, and shutdown. HTTP
middleware and the WebSocket handshake use the same access policy in
`src/access.rs` and map its outcomes to their respective protocols.

On a document PUT, the extractor acquires an upload permit before reading the
body. The handler passes the permit to `DocumentWriter::apply_document_update`
in `src/vault/document_update.rs`. The writer checks the request against a read
snapshot and decodes content outside the write lock. The permit stays with the
buffers through cancellation and while waiting for the writer. The write
transaction rechecks preconditions and updates the document and its receipt
atomically. A tracked task commits the transaction and publishes the vault head
after success.

`src/storage.rs` manages per-vault SQLite pools. Reads and writes live in
`src/storage/queries.rs` and `src/storage/mutations.rs`. SQLx initializes new
vaults from `src/storage/migrations/` and verifies the checksum on reopen.
`src/vault/document.rs` defines shared document metadata and snapshots.
`src/vault/document_update/fingerprint.rs` defines the encoding used to
recognize retries against stored receipts. The identifier and portable-path
rules live in `src/vault/ids.rs` and `src/vault/portable_path.rs`.

HTTP payloads and WebSocket messages live in `src/protocol/`.
`src/presence.rs` manages connection admission, change notifications, and
cursor presence for each vault. After the handshake, `SocketSession` in
`src/server/websocket.rs` drives each socket's keepalive and cursor expiry.
Dropping its `AuthenticatedConnection` releases the slot and clears its
presence.

Run `cargo fmt --check`, `cargo clippy --locked --all-targets --all-features -- -D warnings`,
and `cargo test --locked` in this package. The Rust protocol models generate the client's
`services/types/` files.

## 32 MB load and recovery test

From the repository root, run this with Node 25 and a local Linux Docker engine
with cgroup v2 and `memory.peak` support (including a Linux VM on macOS).

```sh
node scripts/server-load/run.mjs
```

By default, the suite runs three trials. Each starts with a fresh vault in the
release image, the default server settings, a one-CPU quota, and swap disabled.
Eight clients keep WebSockets open and edit 128 files. They send diffs for
4 KiB notes, upload 64 KiB binary versions, read back the bytes, rename files,
fetch snapshots, and follow events.
Competing edits occasionally race on the same parent. The suite checks that
exactly one commits. Each run sustains this load for at least 30 seconds and
commits at least 40 MiB of document versions, whichever takes longer.

The run fails below 50 mixed HTTP requests/s, above 250 ms p95 for any measured
operation, or on a request timeout (5 s), protocol error, or data mismatch.
Latency includes reading the response body. Throughput includes the whole timed
client loop between seeding the vault and starting recovery.

Docker enforces a 30,000,000-byte memory limit. The margin accounts for transient
kernel charges above the configured limit. A sibling container reads the server
cgroup's `memory.peak`, `memory.max`, `memory.swap.max`, and `memory.events`
at startup, before the crash, and after recovery. The run fails if the peak
exceeds **32,000,000 bytes** or the kernel reports an out-of-memory event.
The high-water mark includes charged file cache. The load generator runs on the host.

Once every socket observes the final event, the suite sends `SIGKILL`, restarts
from the same volume, and checks the manifest, every current file's bytes,
the full sequence of acknowledged request IDs, and an old write retry and its
immutable content. A fresh write must then reach a reconnected client.
The measurements apply to this file-size, vault, and concurrency profile.

Set `LOAD_TEST_SECONDS` and `LOAD_TEST_RUNS` for a longer soak or a single run.
`LOAD_TEST_CLIENTS` changes concurrency (16 files per client) and
`LOAD_TEST_ATTACHMENT_KIB` changes the binary file size. `LOAD_TEST_DB_CONNECTIONS`
overrides `database.max_connections_per_vault` for the test. Set `LOAD_TEST_IMAGE`
to reuse an already-built sync-server image. The runner prints per-operation
request counts and latency percentiles plus the kernel counters. Each run uses
a random loopback port and removes its container and test volume on exit.

### Measured results

These measurements used sync-server 0.14.0 on Linux arm64 in Colima on an
Apple M5 (Docker 29.2.1, one CPU quota). Peak memory includes recovery.

| Clients | Binary file | SQLite connections per vault |      Runs | Mixed requests/s | Highest operation p95 | Peak memory |
| ------: | ----------: | ---------------------------: | --------: | ---------------: | --------------------: | ----------: |
|       8 |      64 KiB |                 12 (default) |  3 × 30 s |      1,551–1,574 |               42.7 ms |    30.15 MB |
|       8 |      64 KiB |                 12 (default) | 1 × 180 s |            1,280 |               43.6 ms |    30.15 MB |
|      12 |     256 KiB |                            2 |  3 × 30 s |      1,036–1,195 |               46.6 ms |    30.35 MB |

All seven runs in the table passed the performance and recovery checks with zero OOM events.
The 180-second run committed 1.48 GB of document versions and recovered all
78,123 acknowledged mutations. Its slowest request took 1.39 s.

With the default SQLite pool, the kernel OOM-killed the server in both trials
of the 12-client, 256 KiB workload under the 30 MB container limit. Both
coincided with the image's first health check. Run the two-connection profile
with the following settings.

```sh
LOAD_TEST_CLIENTS=12 LOAD_TEST_ATTACHMENT_KIB=256 LOAD_TEST_DB_CONNECTIONS=2 node scripts/server-load/run.mjs
```

## API v5

All routes below are relative to `/vaults/:vault_id`. Data routes require bearer
authentication. Send a nonempty `Device-Id` header on `PUT /documents/:document_id`. The
public `GET /config` reports the server version, API version, mergeable
extensions, and whether the token grants access to the vault. The WebSocket
authenticates its first message.

| Endpoint                                                   | Purpose                                                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /vault-snapshot`                                      | Read all live documents and `stateTag` (`ETag` / `If-None-Match` → `304`).                 |
| `PUT /documents/:document_id`                              | Atomically create, edit, rename, or delete a document against its `parentVersionId`.       |
| `GET /documents/:document_id/history`                      | Page through historical content version metadata for a document (`?before=N&page_size=S`). |
| `GET /documents/:document_id/versions/:version_id/content` | Read the immutable bytes of one content version.                                           |
| `GET /ws`                                                  | Receive vault-change hints and ephemeral cursor positions.                                 |

Document IDs and request IDs use lowercase, hyphenated UUIDs in the `8-4-4-4-12`
format.

### Unified document updates

`PUT /documents/:document_id` handles create, edit, edit+rename, rename-only,
and delete in one atomic transaction:

```json
{
  "requestId": "2e3ac3fe-a8d2-49ef-bdba-30ab5b7336f1",
  "parentVersionId": null,
  "baseStateTag": "0:empty",
  "path": "notes/hello.md",
  "content": { "type": "Snapshot", "value": "aGVsbG8=" }
}
```

- **Create**: `parentVersionId: null`, `path: "..."`, `content: Snapshot`.
- **Edit (optionally with rename)**: `parentVersionId: v`, `path: "..."`, `content: Snapshot | Diff` (a `Diff` applies against the document's `contentVersion`).
- **Rename-only**: `parentVersionId: v`, `path: "..."`, omit `content` (bumps `version` while keeping `contentVersion` unchanged so peers do not re-download bytes).
- **Delete**: `parentVersionId: v`, `path: null`, omit `content`.

Every PUT requires an explicit `path` field. An omitted field returns HTTP 422.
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

`PUT /documents/:document_id` returns tagged `Accepted` or `Deleted`
with the new `stateTag`, or `Conflict { headEventId }` on CAS mismatch or path
collision. An accepted request stores its UUID and payload fingerprint in
`events`. An exact retry of a content write or delete returns its original
acknowledgement, including after a restart. A rename retry returns its original
acknowledgement while that rename is the document’s current version. Once another
change supersedes it, the retry returns `Conflict` with the current vault head.
Reusing a request ID with a different payload or operation returns HTTP 400
(`ClientError`).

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
Authenticated sockets for one vault share an in-memory hub that advances on
every committed mutation. Each connection receives an initial `vaultChanged`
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
`fullfsync`, and foreign keys. `documents` stores `content` as its final column so
metadata and snapshot queries never traverse blob overflow pages; live state is
indexed in `current_documents`.

Stop the server before backing up or restoring database files (or use SQLite's
online backup API for a single vault).

## Upload limits

`server.max_body_size_mb` (default `512`) bounds both the encoded HTTP request body
and the reconstructed document size. SQLite's 1,000,000,000-byte row limit also
bounds the document, including attribution and record overhead.
Across all vaults, `server.max_concurrent_uploads` (default `4`) limits the number
of document PUTs that may buffer a body, reconstruct content, or wait to write it.
The same setting sizes a separate pool of permits for in-memory content downloads.
Adjust it to the memory available for the largest documents your server accepts.

## Configuration and logging

Pass an optional config file path as the single positional CLI argument (default
`config.yml`), or `--healthcheck` to probe the configured server's `/config`
endpoint. On first start, the server writes generated admin credentials to a
private temporary file (`0600` on Unix), syncs it, and publishes it atomically
without clobbering a concurrently created file. Unknown configuration fields are
rejected on startup.

The standalone default for `server.host` is `127.0.0.1`. The Docker image sets
`VAULT_LINK_DEFAULT_HOST=0.0.0.0` so published ports work on first start. An
explicit `server.host` in the config takes precedence. User tokens must contain
at least one non-whitespace character and have no surrounding whitespace.

```yaml
database:
  databases_directory_path: databases
  max_connections_per_vault: 12
server:
  cursor_timeout: 1m
  host: 127.0.0.1
  port: 3000
  max_body_size_mb: 512
  max_concurrent_uploads: 4
  max_clients_per_vault: 256
  response_timeout: 30m
  websocket_send_timeout: 10s
  websocket_handshake_timeout: 5s
  websocket_ping_interval: 30s
  cors_allowed_origins:
    - "*"
  mergeable_file_extensions:
    - md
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
`1m`. The HTTP response deadline is `server.response_timeout`. Each WebSocket
write uses `server.websocket_send_timeout`, and the first authentication message
must arrive within `server.websocket_handshake_timeout` of the upgrade. The
server sends keepalive pings every `server.websocket_ping_interval` (a positive
duration) and closes the socket if it receives nothing by the next ping.

Older configuration files can still set `database.cursor_timeout`. New files use
`server.cursor_timeout`. Specify this setting in one section.

Omitted `allowed_vaults` grants access to all vaults. Set
`server.cors_allowed_origins: []` to disable cross-origin browser access; CORS
methods (`GET`, `PUT`) and protocol headers are fixed. The WebSocket upgrade
checks browser origins too. When terminating TLS at a reverse proxy, include
the public browser origin in the allowlist. Native clients can omit `Origin`.

Incoming WebSocket messages are limited to 64 KiB. A cursor update may contain
up to 128 documents, 1,024 cursor spans, 4 KiB per path, and 16 KiB of path bytes
in total, and rapid cursor floods are rate-limited per connection.

Logs are written to `stderr` (respecting `NO_COLOR` and terminal detection).
Control verbosity via `RUST_LOG` (default `info`, e.g. `RUST_LOG=sync_server=debug`).
