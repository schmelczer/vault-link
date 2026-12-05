# Sync client architecture

`sync-client` is built around **one serialized reconciliation loop**, coordinated by
[`Syncer`](../../frontend/sync-client/src/sync-operations/syncer.ts). It combines the
current files on disk, saved sync state, and newly fetched remote state; applies
the resulting local changes; then uploads outstanding local differences.

This overview comes from the TypeScript implementation, reviewed on 2026-09-27.
It covers client syncing and the endpoints it calls.

[`SyncClient`](../../frontend/sync-client/src/sync-client.ts) is the public entry
point. It wires everything together using injected filesystem, persistence, HTTP,
and WebSocket implementations. It also manages startup, settings changes, reset,
and shutdown.

The normal flow looks like this:

```mermaid
flowchart TD
    A["Local notifications · WebSocket hints · Poll/retry timer"] --> B["SyncScheduler"]
    B --> C["Syncer"]
    C --> D["Resolve any persisted upload"]
    D --> E["Fetch and fold remote events"]
    E --> F["Scan current local files"]
    F --> G["Reconcile paths and content"]
    G --> H["Apply filesystem changes, then save metadata"]
    H --> I["Prepare and persist one upload"]
    I --> J["Send upload and save acknowledgement"]
    J --> E
```

The loop becomes idle when there is no upload or newly requested pass.

The central state is
[`StoredDatabase`](../../frontend/sync-client/src/persistence/database.ts):

| Field | Meaning |
|---|---|
| `fileManifest` | Last incorporated server manifest. Serves as the base for comparing path changes. |
| `local` | Current document ID → path mapping, including files awaiting upload or download. |
| `documents[id].base` | Content version and hash last incorporated for that document. |
| `documents[id].observedHash` | Last observed local content hash. Absent means it has not been materialized locally; `""` marks presence awaiting scanning. |
| `documents[id].remote` | Remote content version still needing incorporation, including deferred downloads. |
| `lastSeenUpdateId` | Last incorporated event cursor. |
| `pending` | One exact outgoing request, persisted until its result is handled. |
| `excluded` | Saved original server paths for excluded documents, preserving reconciliation information while they are ignored or oversized. |

There are **two separate three-way comparisons**: paths use the saved manifest as
their base; content uses each document's saved version/hash. A rename can therefore
preserve document identity and content history.

Here is how the components fit into a sync attempt.

1. **Schedule work and bootstrap if necessary.**

   [`SyncScheduler`](../../frontend/sync-client/src/sync-operations/sync-scheduler.ts)
   ensures only one attempt runs at a time. Notifications received during a pass
   request another pass and are coalesced.

   Triggers include local changes, WebSocket `vaultChanged` messages, WebSocket
   connection changes, and configured polling/retry timers.

   At the beginning, `Syncer` reloads uncertain saved state and obtains cached
   server configuration. If `lastSeenUpdateId` is absent, it fetches a vault snapshot
   and reconciles it with local files. Once initialized, it enables the WebSocket
   connection.

2. **Resolve a pending upload, then gather remote changes.**

   A saved request is completed **before fetching newer events**. Otherwise, an
   upload that succeeded before a connection failure could be mistaken for a
   competing remote edit.

   [`RemoteHistoryReader.read()`](../../frontend/sync-client/src/sync-operations/remote-changes.ts)
   fetches all event pages, validates continuity, and folds them into the latest
   manifest and latest content head per document. Files are reconciled against
   that combined result.

3. **Scan disk and reconstruct local state.**

   [`LocalFileScanner.scan()`](../../frontend/sync-client/src/sync-operations/scan.ts) first
   replays queued logical create/move/delete notifications using
   [`replayLocalEventIntoState`](../../frontend/sync-client/src/sync-operations/local-events.ts).
   It then enumerates files, checks exclusions and sizes, reads content, and
   computes hashes.

   Explicit notifications preserve document identities. Without a notification,
   the scan infers a rename only when a missing file and a newly discovered file
   have a unique matching, nonempty content hash.

   Content edit notifications simply wake the loop; the scan reads the actual
   bytes. Scanning happens even when the remote event batch is empty.

4. **Reconcile paths and plan content writes.**

   [`reconcileFileManifest`](../../frontend/sync-client/src/sync-operations/file-manifest.ts)
   compares the previous server paths, local paths, and incoming server paths. Its
   underlying rule per document is:

   ```ts
   chosenPath = remotePath === basePath ? localPath : remotePath;
   ```

   So a local rename/deletion survives when the remote path is unchanged; a changed
   remote path wins otherwise. Path collisions get deterministic conflict names.
   Exclusion handling preserves protected local occupants and their original
   comparison bases.

   [`ContentSync.planDownload`](../../frontend/sync-client/src/sync-operations/content-sync.ts)
   then considers each resulting document. It obtains missing metadata, fetches
   the required base and remote content versions, reads local content, and prepares
   any necessary write.

   [`mergeContent`](../../frontend/sync-client/src/sync-operations/content.ts) keeps
   the changed side when the other matches the base. Concurrent edits to supported
   text are merged with `reconcile-text`; concurrent unmergeable content takes the
   remote version. With no shared base, text merging uses an empty parent.

   After reconciliation, the document's `base` describes the remote version. If the
   merged local content differs from it, that difference remains eligible for
   upload.

5. **Apply the plan to disk, then save metadata.**

   [`FilePlanExecutor.executeFilePlan`](../../frontend/sync-client/src/file-operations/file-plan-executor.ts)
   performs deletions, renames, and content writes through the filesystem adapter.
   [`FileRenamer`](../../frontend/sync-client/src/file-operations/file-renamer.ts)
   handles occupied destinations, directory collisions, and temporary
   relocations needed for rename swaps. Destination errors propagate without
   substituting a recovery filename.

   Callers capture
   [`LocalEventJournal.revision`](../../frontend/sync-client/src/sync-operations/local-event-journal.ts)
   before preparing the target metadata and content writes, then pass the journal
   and captured revision to
   `executeFilePlan(next, writes, localEvents, planningLocalEventRevision)`.
   A create/delete/move notification arriving during planning invalidates that
   revision and rejects the plan. Content-only notifications wake sync without
   invalidating the check. Plans without content writes pass `{}` for `writes`.

   [`FilePlanSession`](../../frontend/sync-client/src/file-operations/file-plan-session.ts)
   tracks one `executeFilePlan` call, shared by `FilePlanExecutor` and `FileRenamer`. Its
   `current` state follows the document identities as files move; `planned` is the
   metadata to commit after the batch. Both maps remain mutable during the session.
   The session also carries content writes and affected paths. Its lifecycle is:

   - `abortIfStale()` rejects new identity notifications before mutations begin.
     The captured revision covers both the preceding planning work and session
     preparation up to the first mutation.
   - `beforeFileMutation()` validates immediately before the first file mutation
     and switches the session to replaying notifications. Call it before every
     write, delete, rename, or collision removal, including before updating
     `current` for an imminent move or write. Later calls reject any notifications
     not yet replayed between documents. Creating
     empty parent directories alone does not cross this boundary.
   - `incorporateLocalEvents()` flushes notifications between documents and before the
     metadata commit. Before mutations begin, new notifications cause a retry;
     afterward, they are replayed into both maps using captured document identities.
     A notification detected inside an operation interrupts the batch. The caller
     saves its completed operations and replayed identities with the previous
     event cursor, so the next pass replays every unapplied remote event.

   For example, renaming `a.md` to `notes.md` in Obsidian while sync downloads a
   remote update invalidates the plan before its first mutation. Sync catches
   `LocalChangesDuringReconciliation` and schedules a fresh pass. If the rename
   arrives after sync has started a rename swap, the session instead incorporates
   it into the working maps so the remaining operations retain the right identities.

   In the production adapters, Obsidian logical renames generate identity
   notifications. Obsidian create/delete/modify events and CLI watcher events only
   wake a scan. Explicit create/delete API calls also invalidate checkpoints.
   The same retry exception covers a file disappearing during server-history
   recovery or an edit invalidating a temporary hash-only base during subsequent
   download planning.

   Content is reread before replacement. For supported text, the adapter's
   `atomicUpdateText` merges against the latest bytes, covering edits made after
   planning.

   Filesystem changes happen before the final metadata commit. An interruption can
   leave partial filesystem progress; a later scan reconciles what is actually
   present.

6. **Persist and send the next upload.**

   [`UploadQueue`](../../frontend/sync-client/src/sync-operations/upload-queue.ts)
   selects **one request at a time**. Changed content takes priority over manifest
   changes. A newly created document enters the uploaded manifest only after its
   initial content has been acknowledged.

   The request ID, parent version, and exact payload are persisted before sending.
   Text can use a diff when the parent content is available in the memory cache;
   otherwise the payload is a snapshot.

   An accepted response updates the saved base and clears `pending`. A `StaleBase`
   response goes through reconciliation, clears the old request as part of that
   application, and allows a new request to be prepared. Sending an upload requests
   another pass through the loop.

Network calls are centralized in
[`SyncService`](../../frontend/sync-client/src/services/sync-service.ts), with
WebSocket setup in
[`WebSocketManager`](../../frontend/sync-client/src/services/websocket-manager.ts).
All paths below are relative to **`/vaults/{vaultName}`**:

| Client operation | Endpoint |
|---|---|
| Load configuration/check connection | `GET /config` |
| Bootstrap or recover from changed history | `GET /vault-snapshot` |
| Fetch remote events, including subsequent pages | `GET /events-since?after={cursor}` |
| Obtain a missing document head | `GET /documents/{id}/metadata` |
| Fetch base or remote content | `GET /documents/{id}/versions/{version}/content` |
| Upload content | `PUT /documents/{id}` |
| Upload paths/membership | `PUT /file-manifest` |
| Receive sync wakeups | WebSocket `/ws` |

Persistence and recovery support this loop. `Database` commits complete metadata
snapshots, while
[`ClientMetadataStore`](../../frontend/sync-client/src/persistence/client-metadata-store.ts)
serializes updates to the shared persistence record. The
[`notification queue`](../../frontend/sync-client/src/sync-operations/local-change-queue.ts)
is saved separately within that record; `lastAppliedLocalChangeId` prevents
replaying notifications already incorporated into the database.

Transient failures use the retry timer. Authentication, API compatibility, and
permanent errors block automatic retries. A permanently rejected upload retains
its exact request until an explicit reset or settings change retries it. If the
transport detects changed server history, `Syncer` rebuilds its state, preserves
local work—including assigning new identities to edited previously synced
documents—and bootstraps again.
