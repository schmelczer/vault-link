# Sync client (API v9)

`SyncClient` owns the connection and reports document status. The
[scheduler](src/sync-operations/scheduler.ts) combines local edits,
WebSocket notifications and polling into one pass at a time.

## Following an edit

Start with [`reconcile`](src/sync-operations/reconcile.ts). A pass uses one
[journal](src/persistence/journal.ts) from recovery through upload.
`journal.state` is the working copy. Readers see `store.state` only after a
successful commit.

1. **Scan.** Finish cleanup for interrupted moves and deletes, read the
   server snapshot and [scan the disk](src/sync-operations/local-scan.ts).
   A 304 response reuses a complete cached checkpoint. The scan matches
   file identities before recording each changed file with its path and
   hash. It can reuse a fingerprint for files the watcher left clean.
2. **Apply remote changes.** The [file executor](src/file-operations/file-apply.ts)
   [assigns paths](src/sync-operations/manifest.ts), updates existing content,
   frees occupied paths, then creates missing files. It recalculates paths
   after preserving conflicting edits. A rename reads its source from the
   journal so it can pick up a file parked under a temporary name.
3. **Upload.** [`uploadChanges`](src/sync-operations/upload.ts) compares
   the observed hash with the last shared content hash. It verifies the
   bytes again, saves a request ID before the PUT and records the server’s
   acknowledgement. The client plans the upload order from one snapshot
   and chooses temporary names as the server acknowledges each move.

A server conflict, a gap in server versions or a concurrent local edit
requests another pass within the same sync attempt. The scheduler keeps
the status at `SYNCING` and carries any newly dirty paths into the next pass.
If the same local path changes again or the server rejects the same path
twice at an unchanged checkpoint, the attempt reports `FAILED`. The scheduler
keeps the dirty paths and retries after `networkRetryIntervalMs`.

When storage fills during a download or rename, the client defers the
operation and any transfers waiting for it to free a path. Independent
transfers can still finish before the client reports the storage error.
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
implementation, pass `transport: fetchTransport(customFetch)` to
`SyncClient.create`. A host can also provide an `HttpTransport` directly.

Node hosts import `NodeFileSystemOperations`, `StreamingFiles` and
`ClientPersistence` from `sync-client/node`. Use `NodeFileSystemOperations`
when the host reads whole files. The CLI pairs `StreamingFiles` with its
HTTP transport to hash, transfer and stage content incrementally. The
browser entry point stays independent of the Node APIs.

Each PUT uses `multipart/form-data` with the client's `deviceId` in the
JSON `metadata` field. Creates and edits include the
binary `file` and its `sha256` digest, even when the file is empty. Renames,
deletions and restores from the recycle bin send only `metadata`.
Concurrent text edits are merged only when each input fits in 16 KiB.
An oversized local file, remote version or common ancestor causes the
client to keep both conflicting edits under separate names.
Hosts need Web Crypto with `crypto.randomUUID()` and either a global
`WebSocket` or a `webSocket` constructor passed to `SyncClient.create`.

Filesystem adapters now take one options object in place of the positional
`listFilesRecursively(root, skip, observe)` arguments. Return
`{ files, blocked }` from `listFilesRecursively({ root, skip, unsupported })`.
Call `skip` before including a file or descending into a folder. Each file
has a `path` and an optional `stat`. Omit `stat` to request a fresh lookup,
for example when an editor has unsaved changes. Reject unsupported entries
by default. With `unsupported: "report"`, collect their paths in `blocked`
so sync can protect them without following them.

Before the first connection, call `client.previewFirstSync(connection, signal)`
to estimate changes without saving settings or starting sync. Adapters must
honor `readOnly: true` during a preview by skipping any staging cleanup or
recovery writes. Equal-sized files larger than 16 KiB remain possible conflicts
until the real sync compares their bytes.

The preview groups paths by `upload`, `download`, `merge`, `conflict`,
`possibleConflict` and `unchanged`. Use `previewGroups(preview)` and
`previewNote` from `sync-client/presentation` for the English labels and
explanation. Hosts can also map `PreviewOutcome` to their own labels.

The client distinguishes `DocumentId`, `RelativePath`, `ContentHash`,
`VaultUpdateId` and `StateTag` in TypeScript. Use the corresponding parsers,
such as `parseDocumentId` and `parseStateTag`, when reading external values.
The wire and checkpoint formats still use strings and numbers.

`client.getTrash()` lists recoverable deletions. Pass a non-null `nextBefore`
to fetch the next page. `client.restoreDeletedDocument(entry, path)` creates
a new document, defaulting to the original path and refusing collisions.

Pass the version returned by `getDocumentHistory` to `getDocumentVersionContent`
or `restoreDocumentVersion`. Its `stateTag` identifies the original history
even if a backup restore reuses the version number.
Before sending a restore, the client checks the current file on disk against
the synced version. If an edit has yet to reach the watcher, the client
queues it for sync and stops the restore.

`SyncClient.create()` rejects invalid saved server URLs, even when sync is
disabled. Before setup, omit `remoteUri` from stored settings. The client
can save local preferences in this state. Setting an empty URL or enabling
sync without a server fails before any settings are written.

`start()`, `reset()` and settings changes that request a sync wait for it to
finish by default. Disabling sync can cancel that work while the caller waits.
Use `setSettings({ isSyncEnabled: false })` to pause. Scans check for
cancellation between files, and the CLI also checks between hash chunks.
Any file mutation already in progress finishes its journal commit before
the pause completes. Resume rescans outstanding changes.
Use `setSettings(change, { waitForSync: false })` to return after the settings
are saved and listeners have run. Ignore patterns and size limits trigger a
rescan while keeping the current connection. Timeout and interval changes
apply without starting another pass.

With sync enabled, the first pass waits for a valid WebSocket reply. If the
connection fails or the handshake times out, startup rejects before
scanning files. Call `reset()` to try again.
After a successful handshake, the client automatically reconnects if the
socket drops and requests a sync when it reconnects.

Periodic polling is off by default. In a partial settings update, omit
`syncIntervalMs` to keep the current interval or pass `undefined` to disable it.

After applying credentials, `checkConnection({ useSession: true })` can
report the session's configuration result, including an immediate failure.
`checkConnection()` always makes a fresh request and also works while paused.

Pass an array or set of paths to `syncLocallyUpdatedFiles`. Use
`syncLocallyUpdatedFiles([path])` for one edit and
`syncLocallyUpdatedFiles([oldPath, newPath])` for a rename.
The client marks files dirty synchronously and skips internal paths individually.
Renaming across the `.vault-link-sync` boundary still syncs the visible side.

After a successful pass, a watcher batch can update existing files directly
when the server returns 304. The client checks each reported path and hashes
its bytes even if its fingerprint matches. New or missing paths, changes
to file identity or eligibility, recovery and server changes require a full
listing. Call `requestSync()` if the watcher loses events. Startup, resume,
manual sync and hourly verification read the vault again while sync is active.

Use `updateLocalCursors(cursors)` to report a selection change. The client
shares and displays cursors only for eligible documents. It coalesces cursor
refreshes for file notifications in the same turn and refreshes again after
each pass.

Hosts with a live file index can listen to `onSyncStateChanged` and call
`getPendingTransfers(files, dirtyPath)` with stable file IDs, paths and
revisions. Revisions must match the fingerprints reported by the adapter.
The activity view uses the same upload decisions and document exclusions as
the sync pass, then checks the live index for changes since the last scan.

Read `client.transferProgress` for the active file and subscribe with
`client.onTransferProgress.add(listener)`. The listener receives the path,
direction, transferred and total file bytes, recent bytes per second and
the number of other files planned in this direction. It receives `undefined`
when a transfer ends, including failure or cancellation. A completed byte
count can precede server acknowledgement or local publication. Metadata
operations, preview and history reads do not count as sync transfers.

A custom HTTP transport can call `onProgress` with the cumulative file byte
count for the request. Omit multipart framing. Transports without progress
events still report file start and completion.

Filesystem adapters now require `writeIfUnchanged` and `deleteIfUnchanged`.
The sync engine no longer calls the unguarded `write` or `deleteFile` methods.
Compare the expected bytes at the mutation boundary and throw
`SyncError.localChange(path)` if they changed. An undefined expectation
requires an absent file. Adapters may also provide `atomicUpdateText` for
live text edits and cursor preservation.

`FileSystemOperations` is a union of supported adapter configurations.
For class-based adapters, remove `implements FileSystemOperations` and
check the instance when passing it to `SyncClient.create`. TypeScript
also checks an expression like `new Disk(root) satisfies FileSystemOperations`.

The client uses `rename` by default. Adapters can provide either
`renameIfUnchanged` to check the source revision or the pair
`recoverableRename` and `finishRename` to resume interrupted copies.
The client persists the recovery ticket before the move and releases it
after committing the file identity.

If a guarded write or rename can report the exact revision it committed,
return its `FileStat` from `writeIfUnchanged` or `renameIfUnchanged`. This
keeps a completed download out of pending uploads without an extra scan.
Otherwise return nothing. A separate `stat` after the operation could pick
up a newer local edit and associate it with the wrong content hash.

## Main boundaries

| Boundary         | Start here                                                                             | Responsibility                                                         |
| ---------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Client           | [SyncClient](src/sync-client.ts)                                                       | Public API, session cancellation, transport and cursor lifecycle.      |
| Scheduling       | [Scheduler](src/sync-operations/scheduler.ts)                                          | Dirty paths, sync status, polling and retries.                         |
| Reconciliation   | [Pass](src/sync-operations/reconcile.ts)                                               | Snapshot, recovery, scan, file application and upload ordering.        |
| Persistence      | [Store](src/persistence/store.ts), [journal](src/persistence/journal.ts)               | Serialize saves and publish committed snapshots and path ownership.    |
| Data and policy  | [State](src/persistence/state.ts), [settings](src/persistence/settings.ts)             | Document states, receipts, file filters and settings effects.          |
| Network          | [HTTP](src/services/sync-service.ts), [WebSocket](src/services/websocket-manager.ts)   | Protocol, deadlines, configuration and reconnection.                   |
| Decisions        | [Manifest](src/sync-operations/manifest.ts), [content](src/sync-operations/content.ts) | Resolve paths, exclusions and three-way text merges.                   |
| Local scan       | [Scanner](src/sync-operations/local-scan.ts)                                           | Infer moves and verify pending writes against disk.                    |
| Uploads          | [Upload](src/sync-operations/upload.ts)                                                | Confirm replacement bytes before deletes and resume interrupted moves. |
| File application | [Executor](src/file-operations/file-apply.ts), [moves](src/file-operations/rename.ts)  | Update in place, delete, rename and create files.                      |
| Presence         | [Cursor tracker](src/sync-operations/cursor-tracker.ts)                                | Track cursors in memory and refresh active selections.                 |

## Recovery and path handling

The client exposes the checkpoint as a flat JSON object. `SyncJournal` tracks
the affected document IDs and copies each modified table once per commit.
Unchanged rows and tables can be shared across committed snapshots. Hosts
that store rows separately can use the ID set passed to `save`. A missing set
requests a full replacement. The first commit of an initial sync and the
first commit after `journal.reset()` both replace the checkpoint. A failed
save keeps that requirement in place until the replacement succeeds.

The web app and the Node JSON store use [checkpoint rows](src/persistence/rows.ts).
Each row contains the local, remote and pending entries for one document.
Replacing that row also removes any fields cleared by the commit. The web app
saves the header and changed rows in one IndexedDB transaction. The Node
store appends them to a log between full snapshots.

Each pending disk mutation or upload has an entry in `SyncState.inFlight`.
The journal records each completed change before the next operation.
After a restart, the scanner verifies pending disk writes by hash or by
the replacement identity recorded by the filesystem adapter. The identity
can confirm a write even after an in-place edit changes the bytes.

The client keeps a content upload receipt on `Conflict` because a later
change can supersede a committed upload before its retry arrives. When a
local edit supersedes a timed-out request, `unconfirmed` keeps its receipt
until the server advances past the request's parent.
[Upload recovery](src/sync-operations/recovery.ts) checks the saved request ID
with `upload-status` at the new snapshot. If the upload committed, the client
uses the returned version and the saved upload hash as its merge base without
downloading the uploaded bytes. For a missing file, the server also reports
whether the document ID has any history so the client can retry a new create
or preserve local edits under a fresh ID. A failed download after a server
restore retains the old branch's content hash until reconciliation.

The scanner collects file observations before matching identities. It matches
stable local IDs first, then existing paths. A unique non-empty hash can link
a missing file to a new path when the adapter has no stable ID. On initial
sync, remaining files can claim a matching server path. A path skipped by
an ignore rule or size limit can match later if the same server document
still owns it. In that case, identical files share one ID and different
contents stay separate. Other new files get fresh IDs. This also keeps
unrelated notes separate if a file appears at a reserved download path
after a crash.

An editor can change a native file's identity, extension and contents in
one save. The scan records a generation for missing files and possible
replacements in the same checkpoint. An unchanged upload first seen while
the deleted file was still present can fail independently. A newer or
ambiguous upload holds the deletion until its bytes reach the server.
Files over the local size limit retain only a stat observation, without
claiming a path or supplying a cached hash.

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
final destinations. Temporary names must remain visible to the next scan.
The planner checks ignore patterns again after generating conflict names.
Reserved Windows device names get an underscore prefix on disk and on the server.
For example, `AUX.md` becomes `_AUX.md` when that path is free.

If a folder occupies an incoming file's path, the client first applies any
pending moves and deletions of tracked children. It then calls the adapter's
`renameDirectory(from, to)` to move the remaining subtree to a free sibling
such as `Notes (conflict …)`. Preserve empty subfolders and ignored files,
and reject an occupied destination. The incoming file keeps its server path.
Sync scans the moved folder again before uploading its contents. Ignore
patterns also apply to the original paths inside a conflict folder.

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
