# Seeded sync workloads

The fuzzer runs three real clients in live workers against an isolated real server.
Even seeds use the memory filesystem; odd seeds use the production Node filesystem
adapter on temporary native disks. Both share the scripted suite's canonical-state
checks. Polling is disabled so it cannot repair missing notifications; separate
fake-clock tests cover polling.

From `frontend`, after building the server:

```sh
npm run build --workspace sync-client --workspace deterministic-tests --workspace test-client
node test-client/dist/cli.js --seed 42 --iterations 25
node test-client/dist/cli.js --replay /path/to/trace-42.json
npm run test:fuzz-adversarial
```

Each invocation owns its server and database. `--artifacts` selects the output
directory. The trace is written before execution; results retain exercised request
and crash checkpoints, response types and coverage counts. Failures also retain
metadata, visible/durable disk images and CAS requests before cleanup.

## Workload and oracle

Version 2 traces store the editor-intent program once. Replay compiles its steps
and full-state checkpoints, avoiding repeated file contents in large artifacts.
Older version 2 traces with compiled steps still replay from their program.
`model.ts` independently interprets that intent into complete expected file sets:
exact bytes, paths and persistent identity keys. It imports no production merge
implementation and never adopts observed output as the expected state. Deleted
identity keys remain reserved. Concurrent text cases specify exact allowed results;
binary conflicts specify the documented first-committed winner.

Every fresh trace seeds the server before the initial sync, and gives every
client pre-existing local files, including divergent same-path bytes, aliases on
memory disks, and independent local documents. First contact checks binary remote
winners, exact allowed text merges, an edit while a download is held, and excluded
local bytes that survive as an independent conflict copy after unignoring.
Older corpus traces preserve their original bootstrap.

Each epoch composes arbitrary creates, replacements, range deletions, renames,
swaps, permanent deletions and immediate delete/recreate operations. Empty-vault
checkpoints survive client and server resets before new files are created. Conflict
copies stay in the document pool and are subsequently edited, renamed and deleted.
Thirty-two fault/concurrency families run in seeded shuffled cycles, including:

- Three writers editing separated fields and two writers making overlapping edits.
- Forced stale-base races: hold a content CAS while another writer commits, rename
  the local file, then require a new `StaleBase` response and the exact merged bytes.
- Online primitive histories and offline batches, delayed editor notifications,
  and failures before or after durable metadata saves.
- Requests held before send or after receipt while further writes/renames occur;
  dropped create, content and manifest requests with exact retry checks.
- Abrupt worker termination after accepted CAS responses, at metadata-save
  boundaries, and during remote file installation, followed by user edits and
  recovery. Some histories also kill and restart the server.
- Independent multi-client namespace batches, occupied-target replacements,
  rename/rename, rename/create, delete/rename and delete/update conflicts. A gated
  manifest race requires an actual `StaleBase` response. Arbitrary concurrent
  content replacements in these histories use invalid UTF-8 and the independently
  specified first-committed binary winner; text merge races retain explicit oracles.
- Asymmetric partitions lasting three to five rounds: online peers continue
  creating, editing, moving and deleting while an offline client accumulates its
  own work. Complete local file sets and canonical server expectations are checked
  during divergence, then exact bytes and identities are checked after reconnect.
- Ignore/unignore transitions around local atomic saves and remote updates,
  renames or deletions. While excluded, local bytes must remain intact and the
  protected client must emit no CAS uploads. Assertions run before unignoring.
- Atomic editor saves through a temporary file and a replacing rename, with raw
  watcher-style update notifications. Temporary files are excluded from sync.
- Two outstanding content requests spanning multiple editor revisions, repeated
  metadata-save failures on rename notifications, lost acknowledgements and active
  worker resets. Notification journals are drained independently of held requests.
- Stale-base races with binary/text classification and extension changes; byte
  limits just below, exactly at, and above the configured maximum.
- Independent editor changes injected at read, mkdir, write, rename and unlink
  boundaries during remote application.
- Native process death after truncation, partial writes, exclusive copies and
  source unlinks, followed by repeated recovery crashes and metadata-load failures.
  Every requested load failure must fire and is included in behavioral coverage.
- Reserved names, invalid path characters, UTF-8 filename budgets, ancestor aliases
  and several UUID-derived suffix blockers with an independent namespace oracle.
- Soft client resets restart transports; hard resets replace the runtime with
  saved disk/metadata by terminating the live worker, including while a request is
  held. Soft server resets use graceful SIGTERM, hard resets use SIGKILL; both retain the
  database and port. Existing uncertain-request crash families still terminate
  active workers before acknowledgement/save completion.

Inputs include empty text, invalid UTF-8 bytes, Unicode, combining characters,
emoji, BOMs, CRLFs, size/cache boundaries, long filenames, case/normalization
aliases and file/directory conflicts. Initial inventories include 70 and 130
documents to exercise paginated catchup; caches range from zero to 64 KiB.
Every checkpoint checks the full expected state on all replicas and the server.
Full-state checks also repeat after delayed events and crash recovery.

## Campaigns, replay and reduction

`scripts/e2e.sh` replays every checked-in `corpus/*.json` trace before fresh random
seeds. `E2E_SEED` pins a campaign; without it the runner prints and saves a fresh
uint32 seed range. Scheduled CI runs use 100 rounds per worker. The aggregate
`coverage.json` reports actions, CAS responses/payloads and exercised fault
boundaries. These are behavioral counters, not source branch-coverage percentages.

On failure, the CLI automatically tries to remove epochs and individual actions,
recompiling every expected state from the remaining intent. Dependency-invalid
histories are skipped. A reduction must reproduce the same failure twice before
acceptance. `--shrink-attempts` controls the budget (default 32); `--no-shrink`
retains just the original reproducer. Replay `minimized-<seed>.json`, fix the bug,
and commit that concrete program to `corpus/`. Version 1 action traces still replay.
Partition rounds and individual branch actions, and ignored local/remote actions,
also shrink with complete expectations recompiled from the surviving intent.
Pipeline revisions, repeated network drops, namespace blocker counts, recovery
crash counts and metadata-load failure counts shrink under the same two-replay rule.

Request gates and crash targets are replayed and must actually fire. UUID-derived
paths use symbolic identity keys. Seeds do not control OS or server scheduling,
and replay does not reuse production UUIDs. This is broader bug discovery, not a
proof of all possible interleavings or correctness. Native probes model process
death with the kernel's current disk state, not hardware power loss. See the
[full harness documentation](../deterministic-tests/README.md).
