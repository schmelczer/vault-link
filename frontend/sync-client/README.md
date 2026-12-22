# Sync client (API v8)

`SyncClient` is the public entry point. It connects host and WebSocket events
to an internal `Syncer`, whose serialized reconciliation loop synchronizes
document UUIDs, paths, and content. Disk scans establish local files (using persisted
`DocState.fingerprint` values to skip re-reading unchanged files); conditional
`GET /vault-snapshot` (`If-None-Match` / `304 Not Modified`) establishes remote
state, and atomic `PUT /documents/{id}` commits local changes. Unique-hash move
inference preserves identities across local moves, while WebSocket
`vaultChanged` notifications and optional polling wake the loop.

The CLI supplies `FileStreams` and an HTTP transport to hash, transfer and
stage content incrementally. Each PUT uses `multipart/form-data` with the
client's `deviceId` in the JSON `metadata` field. Creates and edits include the
binary `file` and its `sha256` digest, even when the file is empty. Renames and
deletions send only `metadata`.
Concurrent text edits are merged only when each input fits in 16 KiB.
An oversized local file, remote version or common ancestor causes the
client to keep both conflicting edits under separate names.
Hosts need Web Crypto with `crypto.randomUUID()` and either a global
`WebSocket` or a `webSocket` constructor passed to `SyncClient.create`.

Pass the version returned by `getDocumentHistory` to `getDocumentVersionContent`
or `restoreDocumentVersion`. Its `stateTag` identifies the original history
even if a backup restore reuses the version number.

`start()`, `reset()` and settings changes that request a sync wait for it to
finish by default. Disabling sync can cancel that work while the caller waits.
Use `setSettings(change, { waitForSync: false })` to return after the settings
are saved and listeners have run. Ignore patterns and size limits trigger a
rescan while keeping the current connection. Timeout and interval changes
apply without starting another pass.

`syncLocallyUpdatedFile(change)` and `updateLocalCursors(cursors)` are
synchronous notifications. They return immediately without waiting for I/O.

Hosts with a live file index can listen to `onSyncStateChanged` and call
`getPendingTransfers(files, dirtyPath)` with stable file IDs, paths and
revisions. Revisions must match the fingerprints reported by the adapter.

## Main boundaries

| Boundary         | Start here                                                                                                     | Responsibility                                                                                                                                                              |
| ---------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client           | [`sync-client.ts`](src/sync-client.ts)                                                                         | Public API, lifecycle, settings changes, and wiring for transports and cursors.                                                                                             |
| Sync loop        | [`syncer.ts`](src/sync-operations/syncer.ts)                                                                   | Coalesces requests, tracks dirty paths and sync status, schedules retries and polling, and runs each reconciliation pass.                                                   |
| State & policy   | [`store.ts`](src/persistence/store.ts)                                                                         | Single serialized owner of settings, ignore/size rules, and `SyncState` (`DocState` with persisted `fingerprint`, `remoteDocs`, `stateTag`, and `inFlight` receipts).       |
| Network          | [`sync-service.ts`](src/services/sync-service.ts), [`websocket-manager.ts`](src/services/websocket-manager.ts) | HTTP API client with cached/validated server config and `ETag` / `If-None-Match` conditional snapshots; reconnecting WebSocket transport with ping/receive-deadline checks. |
| Decisions        | [`manifest.ts`](src/sync-operations/manifest.ts), [`content.ts`](src/sync-operations/content.ts)               | Three-way path reconciliation (conflict names, exclusions), up-to-date checks, and local three-way text merges.                                                             |
| Local scan       | [`local-scan.ts`](src/sync-operations/local-scan.ts)                                                           | Scans local files, infers moves and verifies pending writes against the bytes on disk.                                                                                      |
| Uploads          | [`upload.ts`](src/sync-operations/upload.ts)                                                                   | Read-only-on-disk atomic `PUT /documents/{id}` (delete-first, cycle-breaking topological order) with `requestId` reuse on retries.                                          |
| File application | [`file-apply.ts`](src/file-operations/file-apply.ts)                                                           | Applies in-place updates, deletes, cycle-safe renames and new files through the [file journal](src/file-operations/file-journal.ts).                                        |
| Presence         | [`cursor-tracker.ts`](src/sync-operations/cursor-tracker.ts)                                                   | Synchronous, in-memory collaborative cursor tracking with zero disk I/O and zero timers while idle.                                                                         |

## Recovery and path handling

Each pending disk mutation or upload has an entry in `SyncState.inFlight`.
The file journal records each completed change before the next operation.
After a restart, the scanner verifies pending disk writes by hash.
The client keeps the upload receipt on `Conflict` because a later change can
supersede a committed upload before its retry arrives.
[Upload recovery](src/sync-operations/recovery.ts) checks the saved request ID
with `upload-status` at the new snapshot. If the upload committed, the client
uses the returned version and the saved upload hash as its merge base without
downloading the uploaded bytes. For a missing file, the server also reports
whether the document ID has any history so the client can retry a new create
or preserve local edits under a fresh ID. A failed download after a server
restore retains the old branch's content hash until reconciliation.

The same [move planner](src/sync-operations/moves.ts) orders local and remote
renames. It temporarily moves a member of each blocked cycle outside all
final destinations. Excluded files keep their paths on both sides. Reserved
Windows device names get an underscore prefix on disk and on the server.
For example, `AUX.md` becomes `_AUX.md` when that path is free.

## Verification

From `frontend/`:

```sh
npm run check -w sync-client
npm run test -w sync-client
npm run build -w sync-client
npm run test:integration -w sync-client
```

The integration suite builds the client and Rust server, starts a temporary
loopback server and injects failures across real file and HTTP operations.
Unit tests under `test/` mirror the decision and adapter boundaries. Protocol
types and filename Unicode tables under `src/services/types/` are generated
from Rust with `bash scripts/update-api-types.sh` at the repository root.
