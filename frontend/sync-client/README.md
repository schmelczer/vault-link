# Sync client (API v4)

One serialized reconciliation loop synchronizes document UUIDs, paths, content,
and empty directories. Disk scans establish local files; HTTP snapshots and
paginated event history establish remote state. Logical host events preserve
identities, while content hints, WebSocket `vaultChanged` watermarks, and
optional polling wake the loop. External editors can change files while the loop
awaits I/O.

## Review the implementation

The [architecture guide](../../docs/architecture/sync-client.md) gives a
30-minute reading order, the state model, and the invariants to check. The main
boundaries are:

| Boundary                 | Start here                                                                                                     | Responsibility                                                                                                                                                                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| State                    | [`store.ts`](src/persistence/store.ts), [`settings.ts`](src/persistence/settings.ts)                           | Single-record `SyncState` (per-document `DocState`, manifest, cursor, tiny `inFlight` upload receipts, `pendingEvents`), serialized atomic saves, and reload latch on uncertain saves.                                      |
| Decisions                | [`manifest.ts`](src/sync-operations/manifest.ts), [`content.ts`](src/sync-operations/content.ts)               | Pure 3-way manifest reconciliation (paths, conflict names, directories, exclusions), manifest deltas, history-reset classification, and content merge/diff decisions.                                                       |
| Local scan               | [`local-scan.ts`](src/sync-operations/local-scan.ts)                                                           | Full and targeted (`scanTargeted`) disk observation with `stat.fingerprint` caching, local-event replay, unique-hash move inference, and server-backup recovery classification.                                             |
| Coordination & lifecycle | [`sync-loop.ts`](src/sync-operations/sync-loop.ts)                                                             | Host wakeups, coalesced serialized passes, retry/poll timers, remote catchup + inline `inFlight` receipt resolution, reconciliation, and batched uploads (`PushContent::Diff` + `FixedSizeDocumentCache`, delta manifests). |
| File application         | [`file-apply.ts`](src/file-operations/file-apply.ts), [`file-renamer.ts`](src/file-operations/file-renamer.ts) | Guarded filesystem execution, no-replace cycle-safe moves, empty-directory management, and narrow `pendingMerge` crash receipts for conflicting 3-way text merges.                                                          |
| Presence                 | [`cursor-tracker.ts`](src/sync-operations/cursor-tracker.ts)                                                   | Lazy, opt-in collaborative cursor tracking with zero timers or disk reads while idle.                                                                                                                                       |

`SyncClient` wires adapters and manages startup, settings, reset, history
queries, and shutdown.

## Behavior to preserve

- **Paths and directories**: Three-way comparison per UUID (`remotePath === basePath ? localPath : remotePath`), followed by deterministic portable conflict allocation (`portable-path.ts`). Manifest absence means deletion, even with local edits. Empty directories are reconciled in the same plan and pushed via `directoryChanges`.
- **Content**: Equal hashes keep existing bytes; single-sided changes win; concurrent eligible UTF-8 text without NUL bytes merges with `reconcile-text` (empty ancestor on first contact); concurrent binary or unmergeable edits take remote. Mergeable text uploads send `PushContent::Diff` when the parent snapshot is in `FixedSizeDocumentCache` and fall back to `Snapshot` on cache miss.
- **Uploads and lost-ACK recovery**: A new document's manifest membership is published only after its initial content is acknowledged. Before sending a PUT, the loop persists a tiny `inFlight` receipt (`requestId` + hash/entries — no bytes). On `Accepted`, it advances only the sent snapshot/manifest, preserving later local edits. On an unknown transport failure, the next `/events-since` catchup resolves the receipt inline by matching `event.requestId`; if absent, the loop re-computes and retries (or drops stale receipts if reverted). Permanent rejections report the failure without sticky persistence blocking later fixes.
- **Fast wake-ups without full-vault rescans**:
    - When WebSocket confirms `wsHeadEventId <= cursor` and no local or pending work exists, wake-ups exit immediately without HTTP or disk I/O.
    - Routine edits on known paths use `scanTargeted` (stat/read only the dirty paths) and skip walking the rest of the vault.
    - Full scans reuse cached `observedHash` whenever `stat.fingerprint` is unchanged, avoiding redundant disk reads.
- **Local events and interruptions**: Create/move/delete events persist into `pendingEvents` before notification promises resolve and bump `localEventRevision`. Any revision change during planning or file application aborts the current plan, commits completed progress with the old remote cursor, and retries cleanly on the next pass.
- **Exclusions**: Ignored and oversized files remain protected. Their original server `basePath` and deferred `remoteHead` allow seamless reconciliation if they later become eligible.
- **Narrow crash receipts**: `pendingMerge` stores only `{ remoteVersion, remoteHash, mergedHash }` (no bytes) and is written only around true conflicting 3-way text merges so a crash before the final metadata commit does not double-merge the same bytes.

`syncIntervalMs` unset or `0` disables periodic scans. Transient failures use
the retry timer; authentication and protocol failures await another explicit
wake. `waitUntilFinished()` reports attempt failures. Pausing or destroying
aborts the HTTP session and waits for pending notification saves.

## Adapters and verification

Filesystem adapters implement [`FileSystemOperations`](src/file-operations/filesystem-operations.ts):
one recursive scan returning files and directories (including empty directories),
`stat` (optionally with an opaque `fingerprint` string for O(1) skip-read
checks), coherent reads, writes, no-replace renames, regular-file deletion,
directory creation, single-directory removal (`deleteEmptyDirectory`), and an
optional `atomicUpdateText` hook for live editor buffer updates (falling back to
read/write when omitted). Adapters reject links, special files, and paths
escaping the vault, and fail scans on unreadable paths instead of treating them
as absent. Metadata belongs outside synced files or under `.vault-link-sync`.
Logical events describe external operations already performed; suppress events
from engine writes and report atomic editor replacements as content hints.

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
