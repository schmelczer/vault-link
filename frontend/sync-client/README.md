# Sync client (API v4)

One serialized reconciliation loop synchronizes document UUIDs, paths, and content.
Disk scans establish the local files; HTTP snapshots and event history establish
the remote state. Logical host events preserve identities, while content events,
WebSocket hints, and optional polling wake the loop. External editors can change
files while the loop awaits I/O.

## Review the implementation

The [architecture guide](../../docs/architecture/sync-client.md) gives a 30-minute
reading order, the state model, and the invariants to check. The main boundaries are:

| Boundary | Start here | Responsibility |
|---|---|---|
| State | [`database.ts`](src/persistence/database.ts), [`requests.ts`](src/persistence/requests.ts) | File identities, incorporation bases, cursors, exact pending request, and atomic metadata commits. |
| Decisions | [`local-events.ts`](src/sync-operations/local-events.ts), [`local-identities.ts`](src/sync-operations/local-identities.ts), [`file-manifest.ts`](src/sync-operations/file-manifest.ts), [`content-plan.ts`](src/sync-operations/content-plan.ts), [`content.ts`](src/sync-operations/content.ts), [`upload-state.ts`](src/sync-operations/upload-state.ts) | Explicit inputs produce new states or decisions without filesystem/network access. Fresh IDs are supplied by callers. |
| Coordination | [`sync-engine.ts`](src/sync-operations/sync-engine.ts) | Order observations, decisions, effects, and commits; resolve pending uploads before observing a newer remote base. |
| Lifecycle | [`syncer.ts`](src/sync-operations/syncer.ts), [`sync-scheduler.ts`](src/sync-operations/sync-scheduler.ts) | Host notifications, serialized attempts, coalescing, retries, and stopping. |
| File application | [`file-application.ts`](src/file-operations/file-application.ts), [`file-plan-executor.ts`](src/file-operations/file-plan-executor.ts) | Save application receipts and outcomes around guarded filesystem effects. Execution has no database or network dependency. |

`SyncClient` wires adapters and manages startup, settings, reset, and shutdown.
I/O helpers observe disk, read complete remote history, fetch content, or prepare
and send uploads; their decision functions return results for the coordinator to
incorporate. `UploadQueue` never commits metadata or calls back into the engine.

## Behavior to preserve

- Paths use a three-way comparison per UUID: keep local when remote equals the
  saved base; otherwise take remote. Allocate deterministic portable conflict
  names after that decision. Manifest absence means deletion, even with local edits.
- Content uses a separate base. Keep the changed side when only one side changed;
  merge concurrent eligible text with `reconcile-text`; concurrent binary or
  unmergeable changes take remote. First contact has an empty text ancestor.
- Publish a new document's membership only after its content is acknowledged.
  Persist an exact request before sending; retry unknown outcomes unchanged.
  Acknowledgements record the sent snapshot, preserving later local changes.
- Attributed create/move/delete events are persisted before notification calls
  resolve. Before mutations, a changed identity-event revision invalidates the plan.
  Between completed documents, events update working identities and execution
  results. Events inside an operation interrupt it; completed progress is saved
  with the old remote cursor for retry.
  Raw watchers supply scan hints; inferred moves require unique nonempty hashes.
- Ignored and oversized files remain protected. Their original server path bases
  and deferred remote heads permit reconciliation when they become eligible.
- Metadata saves replace complete values atomically. File application is best
  effort: a saved per-document base/result-hash receipt recognizes an exact
  completed planned output after an interrupted final save. It stores no bytes.
  Different bytes or uncertain identities return to ordinary reconciliation;
  there is no global filesystem transaction or persisted plan to replay.

`syncIntervalMs` unset or `0` disables periodic scans. Transient failures use the
retry timer; authentication and protocol failures await another explicit wake.
A permanently rejected upload retains its request and blocks syncing until reset
or a settings change permits retry. `waitUntilFinished()` reports attempt failures.
Pausing/destroying aborts the HTTP session; shutdown waits for notification saves.

## Adapters and verification

Filesystem adapters must provide complete scans, coherent reads, no-replace moves,
atomic text updates, and regular-file deletion. They reject links, special files,
and paths escaping the vault. Unreadable paths fail scans instead of appearing
absent. Metadata belongs outside synced files or under `.vault-link-sync`.
Logical events describe external operations already performed; suppress events
from engine writes and report atomic editor replacements as content hints.
Separate processes writing the same vault are not coordinated by this client.

From `frontend/`:

```sh
npm run check -w sync-client
npm run lint -w sync-client
npm run test -w sync-client
npm run test:harness
npm run test:protocol
```

Unit tests mirror the decision and adapter boundaries. The
[shared harness guide](../test-support/README.md) maps interruption, protocol,
restart, and production-adapter suites. Protocol types under `src/services/types/`
are generated from Rust.
