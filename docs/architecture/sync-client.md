# Sync client architecture

The client has one serialized reconciliation loop. `SyncClient` wires adapters;
`Syncer` handles host wakeups and lifecycle; `SyncScheduler` owns attempts and timers;
`SyncEngine` orders observations, decisions, filesystem application, and commits.
An editor or host callback can still change files during any awaited operation.

## A 30-minute review

Read the named contracts and functions first; follow their tests when checking a
rule. Paths below link directly to the implementation.

| Time | Read | Check |
|---|---|---|
| 0–4 min | [`FileState`, `StoredDatabase`, `DocumentState`, `Database.commit`](../../frontend/sync-client/src/persistence/database.ts), [`PendingRequest`](../../frontend/sync-client/src/persistence/requests.ts) | Distinguish local observations, remote incorporation bases, pending wire requests, and application receipts. |
| 4–12 min | [`bindLocalEvent` / `applyLocalEvent`](../../frontend/sync-client/src/sync-operations/local-events.ts), [`reconstructLocalFiles`](../../frontend/sync-client/src/sync-operations/local-identities.ts), [`mergeFileManifests`](../../frontend/sync-client/src/sync-operations/file-manifest.ts), [`mergeContent`](../../frontend/sync-client/src/sync-operations/content.ts), [`content-plan.ts`](../../frontend/sync-client/src/sync-operations/content-plan.ts), [`applyUploadReply`](../../frontend/sync-client/src/sync-operations/upload-state.ts) | Inputs determine decisions without disk/network access; path and content bases have separate meanings. |
| 12–18 min | [`SyncEngine.synchronizePass`, `applyRemoteChanges`, `prepareNextUpload`, `completePendingUpload`](../../frontend/sync-client/src/sync-operations/sync-engine.ts) | Exact pending requests finish before newer remote observations; the engine owns upload and scan commits. |
| 18–25 min | [`FilePlan`](../../frontend/sync-client/src/file-operations/file-plan.ts), [`FileApplication`](../../frontend/sync-client/src/file-operations/file-application.ts), [`FilePlanExecutor.execute`](../../frontend/sync-client/src/file-operations/file-plan-executor.ts), [`FilePlanSession`](../../frontend/sync-client/src/file-operations/file-plan-session.ts) | Trace a swap, a host event during a move, a failed final save, and the next scan. |
| 25–30 min | [`local-identities.test.ts`](../../frontend/sync-client/test/sync-operations/local-identities.test.ts), [`upload-state.test.ts`](../../frontend/sync-client/test/sync-operations/upload-state.test.ts), [`file-plan-executor.test.ts`](../../frontend/sync-client/test/file-operations/file-plan-executor.test.ts), [`correctness-regressions.test.ts`](../../frontend/test-support/correctness-regressions.test.ts) | Compare expected identities, bases, visible bytes, and cursors across the boundary cases. |

## State and ownership

| Saved field | Meaning |
|---|---|
| `parentFileManifest` | Last incorporated server manifest; base for path reconciliation. |
| `actualFileManifest` | Local UUID → path map, including remote documents not yet materialized. |
| `documents[id].base` | Incorporated content version/hash. A null version is a detached old-history hash, used only to classify surviving local edits. |
| `documents[id].observedHash` | Last disk observation. Absent means unmaterialized; `""` means presence awaiting a scan. |
| `documents[id].remote` | Remote content head still to incorporate, including deferred downloads. |
| `documents[id].application` | Hash-only receipt: intended remote base and planned output hash, saved before filesystem writes. |
| `excluded[id]` | Original server path base retained while protected; null means originally absent. |
| `lastSeenUpdateId` | Incorporated remote event cursor. Absence requires a fresh snapshot. |
| `lastAppliedLocalChangeId` | Saved local-event prefix already incorporated into identities. |
| `pending` | Exact content or manifest request, plus any permanent rejection. Its payload may contain content bytes encoded for transport. |

`FileState` contains file reconciliation metadata; `StoredDatabase` adds vault identity,
remote cursor, and the pending request. Document metadata and application receipts
store hashes and version references rather than content copies. Immutable in-memory
snapshots own bytes and hashes; outgoing wire payloads encode snapshots or diffs.

| Layer | Modules | Owns |
|---|---|---|
| Decisions | `local-events`, `local-identities`, `file-manifest`, `content-plan`, `content`, `upload-state`, `history-recovery`, `document-status` | New states, eligibility, merge outcomes, and reply transitions. IDs/policy facts are explicit inputs. |
| Observation/materialization | `disk-inventory`, `scan`, `remote-changes`, `content-sync`, `upload-queue` | Disk/HTTP reads, complete event pagination, snapshot fetching, exact request creation/sending. |
| Coordination | `sync-engine` | Commit ordering, rejection persistence, upload acknowledgements, history reporting, and recovery orchestration. |
| File application | `file-application`, `file-plan-executor`, `file-plan-session`, `file-renamer` | Receipts and metadata commits around filesystem effects; working identities and execution outcomes. |
| Lifecycle/transport | `sync-client`, `syncer`, `sync-scheduler`, `services/*`, `client-metadata-store` | Adapters, session cancellation, wakeups, timers, HTTP history checkpoints, and serialized shared-store saves. |

`foldRemoteEventBatch` is the pure decision inside `remote-changes`; the surrounding
reader performs HTTP. Similarly, `LocalFileScanner.scan()` returns an observation;
the engine commits it before `acknowledgeScan()` consumes journal entries.

## One pass

```mermaid
flowchart TD
    Wake["Host / WebSocket / timer wake"] --> Schedule["Syncer + SyncScheduler"]
    Schedule --> Pending["Resolve exact saved upload"]
    Pending --> Read["Read and fold all remote pages"]
    Read --> Scan["Scan disk; bind/replay local events; commit observations"]
    Scan --> Decide["Reconcile paths; materialize content decisions"]
    Decide --> Apply["Save hash receipts; apply files; commit outcome"]
    Apply --> Prepare["Canonicalize paths; prepare one exact upload"]
    Prepare --> Save["Check event revision; persist request"]
    Save --> Send["Send; apply reply transition; commit"]
    Send --> Pending
```

Initialization fetches a coherent vault snapshot when there is no incorporated
cursor. Normal passes resolve any saved upload first, then read remote history.
[`RemoteHistoryReader`](../../frontend/sync-client/src/sync-operations/remote-changes.ts)
validates contiguous pages and folds final manifest/content heads before applying
anything to disk. Overlapping old events are ignored; gaps and incomplete pages
fail. Pagination progress stays in memory, so a failed read restarts from the
incorporated cursor. Intermediate remote edits already reverted are not applied.

A pass scans even with no new remote events. The engine composes pure path and
content results into a target and writes; `FileApplication` packages their `FilePlan`.
After application, the engine considers one upload.
Content has priority over manifests. New membership waits for initial content
acknowledgement. Sending an upload requests another pass; the loop becomes idle
when no upload or additional wake remains.

## Policy rules

**Identity and paths.** Documents have UUIDs independent of names. Logical events
are bound to IDs before later reuse of paths; applying a bound event changes only
metadata because the host operation already happened. A scan infers an unreported
move only when one missing ID and one new file share a unique nonempty hash;
otherwise it treats the change as deletion/creation. First contact may adopt an
unoccupied remote ID at a matching portable path.

For each UUID, including absence as deletion:

```ts
chosenPath = remotePath === basePath ? localPath : remotePath;
```

Resolve cross-document collisions afterward: protected occupants stay put;
retained remote paths take priority; document-ID ordering breaks other ties.
[`portable-path.ts`](../../frontend/sync-client/src/utils/portable-path.ts) allocates
deterministic conflict names, including file/ancestor and Unicode/case aliases.
Filename components fit within 255 UTF-8 bytes. Empty directories and modification
times are not synchronized. Deletion follows the path decision even with local edits.

**Content.** Equal hashes keep the same bytes. If one side equals the base, keep
the changed side. Concurrent supported UTF-8 text without NUL bytes uses
`reconcile-text`; first contact uses an empty ancestor. Concurrent binary or
unmergeable changes take remote. Editor cursors are repositioned by text merging.
The incorporated content base remains the remote snapshot even when merged local
bytes differ and need uploading. Upload acknowledgements use the sent hash/entries,
not whatever local files contain later. Cached text bases permit diff uploads;
cache misses or excessive diff operation counts use snapshots.

**Exclusions.** Ignored and oversized local occupants are not moved or overwritten.
Retaining their original server path bases prevents exclusion from publishing a
deletion or forgetting a deferred rename. Oversized remote content remains a
metadata head until eligible. Missing unmaterialized downloads are not deletions.

## Filesystem application and recovery

`FilePlan` carries a target `FileState`, writes, and captured identity-event revision.
The executor clones inputs into working identities and an execution result. It has
no database/network dependency. The renamer clears destinations using no-replace
moves, temporarily relocating eligible blockers to visible conflict names for swaps
and cycles. Protected blockers remain; empty directories are pruned without recursively
removing files. Content is reread before replacement; text merges inside the adapter's
atomic updater against its latest bytes and cursors. Generated writes retain the
original merge base and raw remote snapshot, so late edits are reconciled directly
instead of merging an already merged replacement a second time.
Working identities remain visible to event attribution through the final metadata save.

Before any mutation, a new identity event invalidates the captured revision.
After mutations begin, events between completed documents update physical working
identities and the execution result; the input target stays unchanged. The session
accepts that event batch's revision and continues. An event detected inside an
operation interrupts execution; remaining events are incorporated into working
identities and the remaining target is discarded. `FileApplication` saves that
outcome with the previous remote cursor for rescan/replanning. Content-only hints
wake scans without changing the identity-event revision.

Before content effects, `FileApplication` saves a per-document application receipt
containing the intended remote base version/hash and planned replacement hash.
If effects finish but the final metadata save fails, the next eligible scan can
recognize that exact output and incorporate its saved base without merging it again.
The receipt contains no bytes or executable filesystem plan. A mismatch clears the
receipt and returns to ordinary reconciliation; protected files retain it until
readable. Post-planning edits, partial writes, or uncertain identities can prevent
recognition. These cases remain best effort; text merge replay is not assumed to
be generally idempotent.

Metadata persistence is atomic full-record replacement. A failed save requires
reloading the stored old/new record before another commit. Files and metadata do
not form a global transaction: interruption can leave partial effects, visible
conflict files, or partial content. There is no persisted whole-vault plan, recovery
payload staging area, or user-file flush protocol. Power loss can lose bytes or
rename identity. Scans reconcile current disk contents rather than finishing old
filesystem intentions.

## Invariants to check

| Invariant | Enforcement boundary |
|---|---|
| Only one attempt runs per client. | `SyncScheduler` owns the active promise and coalesces wakes. |
| Unknown upload outcomes precede newer bases. | `SyncEngine.synchronizePass()` resolves `pending` before remote reads. |
| Requests are exact and durable before sending. | `prepareNextUpload()` returns a request; engine checks revision and commits it. |
| Later local work survives acknowledgements. | `applyUploadReply()` advances bases from the paired sent request. |
| No partial history is incorporated. | Reader validates/folds all pages before returning. |
| Identity events cannot silently retarget stale effects. | Revision checks guard scanning, request preparation, and mutations; interrupted outcomes retain the old cursor. |
| Events are consumed only after identities are durable. | Engine commits scan result before journal acknowledgement. |
| A known completed output need not merge twice. | Saved application hash plus matching identified disk observation. |
| Exclusion is not a remote deletion. | Retained path bases, protected occupants, and upload manifest construction. |

## Failures and changed server history

Transient failures use the retry timer. Authentication, protocol-version, and
permanent failures block automatic retries. A rejected upload retains its exact
request and message across restarts; local edits alone do not clear it. Reset or
settings changes permit retry. `waitUntilFinished()` reports the attempt failure.
Polling is opt-in (`syncIntervalMs > 0`); WebSocket messages are wake hints only.

HTTP history checkpoints identify server event incarnations independently of numeric
versions. On mismatch, the engine scans and saves a history reset before releasing
the old checkpoint. [`recoverHistoryState`](../../frontend/sync-client/src/sync-operations/history-recovery.ts)
drops old requests, receipts, and versions. Clean survivors retain detached hashes;
unsent edits become separate local documents, with conflict names where necessary.
Protected files defer classification until eligible. Recovery then bootstraps from
the restored snapshot.

The [package README](../../frontend/sync-client/README.md) lists validation commands;
the [shared harness guide](../../frontend/test-support/README.md) maps interruption,
restart, protocol, and production-adapter suites. Adapters must provide complete
scans and coherent reads, reject unsafe file types/paths, and suppress logical events
from engine writes. The client does not coordinate separate vault-writing processes.
