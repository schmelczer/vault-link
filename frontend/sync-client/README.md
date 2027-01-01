# Sync client (API v11)

`SyncClient` owns the connection and reports document status. The
[scheduler](src/sync-operations/scheduler.ts) combines local edits,
WebSocket notifications and polling into one pass at a time.

Use a v11 server and fresh client checkpoints. This version changes the
server schema and the checkpoint format without a migration.

## Workspace imports

The CLI and web app import TypeScript directly from this private workspace.
`npm run build -w sync-client` creates `dist/replay.cjs` for recovery tests
and archived fuzz runs. The applications build their own production bundles.

| Entry point                | Responsibility                                                                                              |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `sync-client`              | Create and control a client, change settings, read document versions, observe progress and handle failures. |
| `sync-client/node`         | Use Node filesystems, streaming HTTP and SQLite persistence.                                                |
| `sync-client/host`         | Implement a filesystem, transport, WebSocket or clock. Validate external IDs, paths and file content.       |
| `sync-client/persistence`  | Connect an object store or implement a custom metadata provider.                                            |
| `sync-client/presentation` | Format status, history and failure messages in English.                                                     |

Each event offers `add(listener)` and `remove(listener)`. The function returned
by `add` unsubscribes the listener. Read `client.history.entries` and
`client.history.stats` for snapshots or subscribe to
`client.history.onHistoryUpdated`. Only the engine publishes sync events
and writes history. Import `LogLine` as a type when handling logger events.

## Following an edit

Start with the [rules for one document](src/sync-operations/document-policy.ts)
and their [table of examples](test/sync-operations/document-policy.test.ts).
Compare the file on disk, the server's copy and the last version they shared.
Decide the path and the contents separately.

Suppose you edit `draft.md` offline and a teammate renames it to `plan.md`.
`resolvePath` takes the server's new name. The server's content version
hasn't changed, so there is nothing to download. After the local rename,
`pendingUpload` sees just one write to `plan.md`.

If your teammate also edited the file, `chooseContent` compares three
hashes to decide whether to keep the local bytes, replace them or resolve
a conflict. If your teammate deleted the file, your edit gets a new
document ID because the server cannot reuse the deleted one.

[`reconcile`](src/sync-operations/reconcile.ts) runs these rules for the
whole folder. Each pass uses one [journal](src/persistence/journal.ts).
`journal.state` is the working copy. Readers see changes in `store.state`
after a successful commit.

1. **Scan.** Finish interrupted moves and deletes, read the
   [server snapshot](src/sync-operations/remote-snapshot.ts) and
   [scan the disk](src/sync-operations/local-scan.ts). Match files to IDs
   before recording changes. If the server replies 304 and all known edits
   are in place, the client can skip straight to uploading those edits.
2. **Plan and apply remote changes.** [`planFiles`](src/sync-operations/file-plan.ts)
   takes the two snapshots and produces a [folder plan](test/sync-operations/file-plan.test.ts)
   without touching disk. [Apply the plan](src/file-operations/file-apply.ts)
   by updating existing files at their old paths first. If an edit survives
   a remote deletion or a merge needs a separate copy, give it a new ID and
   plan again. Moves and deletions free names before new files are created.
3. **Upload.** [Order the remaining changes](src/sync-operations/upload-plan.ts)
   so replacement bytes reach the server before a deletion can remove the
   old copy. [Send each request](src/sync-operations/upload.ts) after checking
   the bytes and saving its request ID. A lost reply can then be
   [resolved on the next pass](src/sync-operations/recovery.ts).

A server conflict, a gap in server versions or a concurrent local edit
requests another pass within the same sync attempt. The scheduler keeps
the status at `SYNCING` and carries any newly dirty paths into the next pass.
If the same local path changes again or the server rejects the same path
twice at an unchanged checkpoint, the attempt reports `FAILED`. The scheduler
keeps the dirty paths and retries after `networkRetryIntervalMs`.

[`Deferrals`](src/sync-operations/deferrals.ts) records why each document
had to wait. When storage fills or permissions prevent a rename, the client
defers transfers waiting for that path. Independent transfers can still
finish before the client reports the storage error.
A failed metadata save stops the pass so the client can recover safely.

If the server rejects an upload as too large (HTTP 413), sync records the
file in history and continues with independent transfers. A size rejection
alone waits for the next edit, sync request or poll. Deferred downloads
still retry after `networkRetryIntervalMs`.

For a single local edit the three saves record the scan, the pending request
and its acknowledgement. With several uploads, an acknowledgement can share
the next request’s save. An unchanged pass needs no save.

## Host integration

The default HTTP transport uses global `fetch` and, when available,
`XMLHttpRequest` for file uploads with progress. To supply a custom fetch
implementation, import `fetchTransport` from `sync-client/host` and pass
`transport: fetchTransport(customFetch)` to `SyncClient.create`. A host can
also provide an `HttpTransport` directly.

Node hosts can use `NodeFileSystemOperations` to read whole files. Pair
`StreamingFiles` with `nodeTransport` to hash, transfer and stage content
incrementally. Streamed uploads over 1 MiB wait for HTTP `100 Continue`.

Each PUT uses `multipart/form-data` with the client's `deviceId` in the
JSON `metadata` field. Creates and edits include the
binary `file` and its `sha256` digest, even when the file is empty. Renames,
deletions and restores from the recycle bin send only `metadata`.
Concurrent text edits are merged only when each input fits in 16 KiB.
When two writers insert distinct text at the same unambiguous position in
a nonempty base, the client sorts the insertions in UTF-16 code unit order
and includes each once. Both clients get the same result.
If an input is oversized or a known common ancestor is missing, the client
keeps both edits under separate names.
Hosts need Web Crypto with `crypto.randomUUID()` and either a global
`WebSocket` or a `webSocket` constructor passed to `SyncClient.create`.

Filesystem adapters return `{ files, blocked }` from `listFilesRecursively`.
Call `skip` before including a file or descending into a folder. Each file
has a `path` and an optional `stat`. Omit `stat` to request a fresh lookup.
Report unsupported entries in `blocked` so sync protects those paths
without following them.

When checking a restore destination, the client may request a listing with
`readOnly: true`. Skip staging cleanup and recovery writes for these listings.

The client distinguishes `DocumentId`, `RelativePath`, `ContentHash`,
`VaultUpdateId` and `StateTag` in TypeScript. Use the corresponding parsers,
such as `parseDocumentId` and `parseStateTag` from `sync-client/host`, when
reading external values.
The wire and checkpoint formats still use strings and numbers.

`client.getTrash()` lists recoverable deletions. Pass a non-null `nextBefore`
to fetch the next page. `client.restoreDeletedDocument(entry, path)` creates
a new document, defaulting to the original path. Before sending the request
the client checks the live filesystem for collisions, including edits the
watcher has yet to report.

Pass the version returned by `getDocumentHistory` to `getDocumentVersionContent`
or `restoreDocumentVersion`. Its `stateTag` identifies the original history
even if a backup restore reuses the version number.
Before sending a restore, the client checks the current file on disk against
the synced version. If an edit has yet to reach the watcher, the client
queues it for sync and stops the restore.

`SyncClient.create()` rejects invalid saved server URLs, even when sync is
disabled. Before setup, omit `remoteUri` from stored settings. The client
can save local preferences in this state. Setting an empty URL or enabling
sync without a server fails before any settings are written. The client
also validates the vault name and requires timer values to be whole
milliseconds between 0 and 2,147,483,647 inclusive.

`start()`, `reset()` and settings changes that request a sync wait for it to
finish by default. Disabling sync can cancel that work while the caller waits.
Use `setSettings({ isSyncEnabled: false })` to pause. Scans check for
cancellation between files, and the CLI also checks between hash chunks.
Any file mutation already in progress finishes its journal commit before
the pause completes. Resume rescans outstanding changes.
Use `setSettings(change, { waitForSync: false })` to return after the settings
are saved and listeners have run. Timeout and interval changes apply
without starting another pass.

With sync enabled, the first pass waits for a valid WebSocket reply. If the
connection fails or the handshake times out, startup rejects before
scanning files. Call `reset()` to try again.
After a successful handshake, the client automatically reconnects if the
socket drops and requests a sync when it reconnects.

Periodic polling is off by default. In a partial settings update, omit
`syncIntervalMs` to keep the current interval or pass `undefined` to disable it.

`checkConnection()` always makes a fresh request and also works while paused.

Pass an array or set of paths to `syncLocallyUpdatedFiles`. Use
`syncLocallyUpdatedFiles([path])` for one edit and
`syncLocallyUpdatedFiles([oldPath, newPath])` for a rename.
The client marks files dirty synchronously. It reserves Git and VaultLink
metadata and staging paths. Hidden and temporary files outside these paths
sync like any other files.
Renaming across the `.vault-link-sync` boundary still syncs the visible side.

After a successful pass, a watcher batch can update existing files directly
when the server returns 304. The client checks each reported path and hashes
its bytes even if its fingerprint matches. New or missing paths, changes
to file identity or eligibility, recovery and server changes require a full
listing. Call `requestSync()` if the watcher loses events. Startup, resume,
manual sync and hourly verification read the vault again while sync is active.

Use `updateLocalCursors(cursors)` to report a selection change. The client
sends only the document ID, content version and offsets for eligible documents.
Recipients look up paths in their own vaults. The client groups cursor
refreshes for file notifications in the same turn and refreshes again after
each pass.

Hosts with a live file index can listen to `onSyncStateChanged` and call
`getPendingTransfers(files, dirtyPath)` with stable file IDs, paths and
revisions. Revisions must match the fingerprints reported by the adapter.
The activity view uses the same transfer plan as the sync pass, then checks
the live index for changes since the last scan.

Read `client.transferProgress` for the active file and subscribe with
`client.onTransferProgress.add(listener)`. The listener receives the path,
direction, transferred and total file bytes, recent bytes per second and
the number of other files planned in this direction. It receives `undefined`
when a transfer ends, including failure or cancellation. A completed byte
count can precede server acknowledgement or local publication. Metadata
operations and history reads do not count as sync transfers.

A custom HTTP transport can call `onProgress` with the cumulative file byte
count for the request. Omit multipart framing. Transports without progress
events still report file start and completion.

The engine uses `writeIfUnchanged` and `deleteIfUnchanged` for buffered
content. Compare the expected bytes at the mutation boundary and throw
`SyncError.localChange(path)` if they changed. An undefined expectation
requires an absent file. The web editor owns live selections and drafts.

Adapters provide either `renameIfUnchanged` to check the source revision
or the pair `recoverableRename` and `finishRename` to resume interrupted copies.
The client persists the recovery ticket before the move and releases it
after committing the file identity.

If a guarded write or rename can report the exact revision it committed,
return its `FileStat` from `writeIfUnchanged` or `renameIfUnchanged`. This
keeps a completed download out of pending uploads without an extra scan.
Otherwise return nothing. A separate `stat` after the operation could pick
up a newer local edit and associate it with the wrong content hash.

## Main boundaries

| Boundary         | Start here                                                                                        | Responsibility                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Client           | [SyncClient](src/sync-client.ts), [session](src/sync-session.ts)                                  | Public API, session cancellation, transport and cursor lifecycle.       |
| Scheduling       | [Scheduler](src/sync-operations/scheduler.ts)                                                     | Dirty paths, sync status, polling and retries.                          |
| Reconciliation   | [Pass](src/sync-operations/reconcile.ts)                                                          | Snapshot, recovery, scan, file application and upload ordering.         |
| Persistence      | [Store](src/persistence/store.ts), [journal](src/persistence/journal.ts)                          | Serialize saves and publish committed snapshots and path ownership.     |
| Data             | [State](src/persistence/state.ts), [settings](src/persistence/settings.ts)                        | Document states, receipts and settings changes.                         |
| Network          | [HTTP](src/services/sync-service.ts), [WebSocket](src/services/websocket-manager.ts)              | Protocol, deadlines, configuration and reconnection.                    |
| Decisions        | [Policy](src/sync-operations/document-policy.ts), [folder plan](src/sync-operations/file-plan.ts) | Reconcile one document, then resolve competing names across the folder. |
| Local scan       | [Match](src/sync-operations/match-files.ts), [record](src/sync-operations/record-scan.ts)         | Infer moves and verify pending writes against disk.                     |
| Content          | [Download](src/sync-operations/content.ts), [merge](src/sync-operations/merge-text.ts)            | Fetch the necessary versions and merge text edits.                      |
| File application | [Paths](src/file-operations/apply-paths.ts), [publication](src/file-operations/publication.ts)    | Move files and guard against edits during a write.                      |
| Uploads          | [Plan](src/sync-operations/upload-plan.ts), [send](src/sync-operations/upload.ts)                 | Order uploads, verify bytes and record acknowledgements.                |
| Restores         | [Restore](src/sync-operations/restore.ts)                                                         | Restore a deleted document or an earlier version.                       |
| Presence         | [Cursor tracker](src/sync-operations/cursor-tracker.ts)                                           | Track cursors in memory and refresh active selections.                  |

## Recovery and path handling

`SyncJournal` tracks the document IDs affected by each commit. It passes
those IDs to `MetadataPersistenceProvider.save` for incremental writes.
Omitting the set requests a full replacement, including after a reset or
a failed save. Committed snapshots are immutable.

A checkpoint records the last committed sync state, including pending
operations that must survive a restart. The client owns the format,
validation, row counts and recovery.

Each [document](src/persistence/state.ts) is `present` (a path and a hash),
`reserved` (a path held for a download) or `absent` (no path). An absent
file can retain its identity so the next scan can recognize an undo.
The shared name and content have separate versions because a rename can
commit without changing any bytes.

- The web app uses `objectStorePersistence` from `sync-client/persistence`.
  The host reads the metadata and document records together and commits
  changes in one IndexedDB transaction. Treat the records as opaque.
- The CLI uses `SqlitePersistence.open(file, { settings, verifyRoot })` from
  `sync-client/node`. The adapter owns the schema, writer lock and transactions.
  The CLI supplies settings from its configuration file and passes the
  filesystem's `verifyRoot` function. Close the adapter after destroying the client.

Each pending disk mutation or upload has an entry in `SyncState.inFlight`.
The journal records each completed change before the next operation.
After a restart, the scanner verifies pending disk writes by hash or by
the replacement identity recorded by the filesystem adapter. The identity
can confirm a write even after an in-place edit changes the bytes.

Before downloading a version, the client compares the local and remote
hashes with the last shared hash. Matching bytes can advance the checkpoint
without a content request. For divergent binary files, the client preserves
the local file first and fetches the remote version once for its final path.

After a lost reply or `Conflict`, [upload recovery](src/sync-operations/recovery.ts)
sends the saved request ID and snapshot to `POST /documents/{id}/upload-status`.
The server either confirms the committed version or cancels the request so a
delayed upload cannot undo a newer edit. A commit newer than the snapshot
requires another scan. A confirmed content upload establishes the merge base
from the returned version and saved hash. If a missing document ID has
already been used and deleted, surviving edits get a new ID.

The scanner collects file observations before matching identities. It matches
stable local IDs first, then existing paths. A unique non-empty hash can link
a missing file to a new path when the adapter has no stable ID. On initial
sync, remaining files can claim a matching server path. Other new files
get fresh IDs. This also keeps
unrelated notes separate if a file appears at a reserved download path
after a crash.

An editor can change a native file's identity, extension and contents in
one save. The scan records a generation for missing files and possible
replacements in the same checkpoint. An unchanged upload first seen while
the deleted file was still present can fail independently. A newer or
ambiguous upload holds the deletion until its bytes reach the server.

When a server file blocks a replacement folder or vice versa, the client
uploads new bytes under a free temporary name and writes tracked edits at
their current server path. It then removes the blockers and completes the
renames. Peers can see temporary names between these requests. The upload
receipt records the server name while the local document keeps the intended
destination, so a restart can finish an acknowledged upload without resending it.

Concurrent binary edits receive separate identities in one batch, then the
client recalculates paths once before moving any files.

The same [move planner](src/sync-operations/moves.ts) orders local and remote
renames. It temporarily moves a member of each blocked cycle outside all
final destinations.
Reserved Windows device names get an underscore prefix on disk and on the server.
For example, `AUX.md` becomes `_AUX.md` when that path is free.

If a folder occupies an incoming file's path, the client first applies any
pending moves and deletions of tracked children. It then calls the adapter's
`renameDirectory(from, to)` to move the remaining subtree to a free sibling
such as `Notes (conflict …)`. Preserve the entire subtree, including
empty subfolders, and reject an occupied destination. The incoming file keeps
its server path. Sync scans the moved folder again before uploading its contents.

Hosts can use the [local path helpers](src/file-operations/local-paths.ts)
before writing, even when sync is offline. Use `normalizePath` for user input
and `validatePath(path, files, folders)` to reject invalid names and collisions.
For a folder move, pass the source folder as the fourth argument.
`suggestPath(path, files, folders, suffix)` finds a free filename and falls
back to the nearest usable parent if the original folder is blocked. Check
the destination again when writing because a suggestion reserves nothing.

Virtual filesystems that store empty folders separately can implement
`listPortablePaths(destination)` to return the files and explicit folders
that might conflict with a destination. The web app uses `PortablePathIndex`
to maintain these candidates as transactions commit. Small adapters can
return all paths.

Sync chooses a free destination and adjusts empty folder names to match
the incoming path's capitalization. These adapters must implement
`renameIfUnchanged` and apply the supplied folder changes in the same
transaction as the write or rename. They cannot use `streams` because
staged downloads bypass `writeIfUnchanged`.

## Verification

From `frontend/`:

```sh
npm run check -w sync-client
npm run test -w sync-client
npm run test:integration -w sync-client
```

The integration suite compares path normalization and alias keys against Rust
for every Unicode scalar and selected combining sequences. Run just this check
with `npm run test:unicode -w sync-client`.

The suite also builds the client and Rust server, starts a temporary loopback
server and injects failures across real file and HTTP operations.
Both `scripts/check.sh` and `scripts/check-browser.sh` run the Unicode and
recovery tests before starting Chromium and WebKit.

Unit tests under `test/` mirror the decision and adapter boundaries. Protocol
types and filename Unicode tables under `src/services/types/` are generated
from Rust with `bash scripts/update-api-types.sh` at the repository root.
