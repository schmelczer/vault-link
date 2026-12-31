# Sync fault scenarios

A scenario is a TypeScript module exporting a typed sequence of user actions and failure boundaries. Saved traces use JSON so they can be replayed as data. Each client runs the built sync-client in a separate, killable Node process with the shared Node filesystem. By default a worker uses Node checkpoint logs, JSON settings and fetch. Actors listed in the scenario's `cli` array use the CLI's streaming filesystem, native HTTP transport and SQLite state. Generated traces select at least one CLI actor. Both configurations default to simulated notifications. The adapter campaign uses the actual CLI file watcher. A private release server uses SQLite in a Linux Docker container. The driver owns the expected files, the accepted-request ledger, and the fault controls outside those processes.

## Run

Use Node 26 and a Linux Docker engine with cgroup v2. On macOS with Colima, set `DOCKER_CONTEXT=colima` for the runner if needed. Run the following commands from the repository root.

```sh
export SYNC_FUZZ_IMAGE=git.schmelczer.dev/andras/vault-link:latest
docker pull "$SYNC_FUZZ_IMAGE"

npm ci --prefix frontend -w sync-client -w local-client-cli -w sync-fuzz
npm --prefix frontend run check -w sync-fuzz
npm --prefix frontend test -w sync-fuzz
bash frontend/sync-fuzz/test-media.sh
node frontend/sync-fuzz/run.ts --corpus --cases 4 --seed 42
node frontend/sync-fuzz/run.ts --cases 1 --seed 37 --rounds 5 --batches 10
node frontend/sync-fuzz/run.ts --sweep
node frontend/sync-fuzz/run.ts --races
node frontend/sync-fuzz/run.ts --mutations
node frontend/sync-fuzz/run.ts --differential --paired --seed 37 --rounds 8 --cases 3
node frontend/sync-fuzz/run.ts --profile combined --paired --seed 42 --rounds 6 --cases 1 --clients 3 --join-files 1
node frontend/sync-fuzz/run.ts --metamorphic --seed 42
node frontend/sync-fuzz/run.ts --explore --all-orders --seed 42
node frontend/sync-fuzz/run.ts --adapters --seed 42 --rounds 3
node frontend/sync-fuzz/run.ts --endurance --seed 42 --rounds 32
node frontend/sync-fuzz/run.ts --cases 2 --seed 42 --mutation-matrix wrong-session,unseen-merge
node frontend/sync-fuzz/run.ts --lifecycle --seed 42 --rounds 1024
node frontend/sync-fuzz/run.ts --guided --duration-seconds 14400 --artifacts /tmp/vault-link-soak
node frontend/sync-fuzz/run.ts --cases 1 --seed 360 --clients 6 --join-files 28 --file-bytes 32768
```

`--cases` chooses the number of generated programs, `--rounds` the number of edit/fault rounds per program. The initial client seeds a shared note. The other clients bring their own inventories and start concurrently. The final reader joins with empty disk and metadata. Omitting the seed picks a fresh one and prints it. `SYNC_FUZZ_IMAGE` selects the server image for each scenario. Server syscall scenarios also use the C compiler in the Dockerfile's Linux builder image.

Use `--batches` to run several batches of `--rounds` in one vault. The clients and their checkpoints carry over, and a writer revisits `log/checkpoint.md` in every batch. Only the last batch ends with a full restart and fresh reader.

A generated program can hold one or two durable requests across several rounds. Writers edit or revert their files while an offline peer mutates a directory tree. The driver then releases the requests or restarts the workers. Independent creates can also accumulate before a single event-count check. Scenarios that depend on a common base still settle before branching.

Generated recovery chains lose a successful upload reply, then interrupt two to four consecutive restarts at checkpoint load or snapshot transfer. A peer saves independent files or repeatedly edits the same document. In the latter case the peer first reads the committed document and must publish each subsequent revision exactly once.

Use `--profile` to select an ordinary generated workload. All profiles use seeded network delays and include at least one CLI worker.

| Profile    | Extra coverage                                                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `standard` | Simulated notifications and the usual observation points                                                                              |
| `strict`   | Check recoverable edits around filesystem and metadata changes, reopen checkpoints, monitor sync status and probe historical receipts |
| `recovery` | Strict checks plus a final same-document recovery chain                                                                               |
| `native`   | A final same-document recovery chain using the CLI watcher for the peer's edits                                                       |
| `combined` | Native recovery with strict checks                                                                                                    |
| `mixed`    | Default. Seed modulo 12 selects combined for 0, native for 1, strict for 2 and standard otherwise                                     |

`--paired` runs the same generated actions with auditing off and then on. Each execution must satisfy the oracle. Concurrent writers can choose different legal orders. The flag also enables a stronger comparison for the ordered differential workload.

Stateful rounds reuse documents across moves, offline edits, deletion, recreation and conflict resolution. A third writer can have an outstanding edit while a user removes a sibling. Clock-driven rounds cross the upload deadline, observe the abort and make another edit during recovery. Cursor rounds deliver an old selection after an edit, then delete the document and reuse its name.

`--differential` runs the same ordered user actions twice, once with Node workers and once with CLI workers. Each run must satisfy the oracle. The two runs must also agree on the normalized document histories. With `--paired`, both adapters repeat the workload under audit and reopen both writers after every full settle or delta. All four histories must agree on document creation, parents, names, sibling placement and bytes.

`--mutations` checks the oracle against 24 deliberate defects. Each variant forks the same archived runtime as its passing control and changes one site in the client, filesystem, persistence or response handling. The response variant changes the data delivered to the worker. The Rust server runs unchanged. Missing or ambiguous source locations, unexecuted or surviving defects and failures for the wrong reason fail the suite. See `mutations.json` for each verdict and `mutation-matrix.json` for the layer, execution evidence and artifact directory.

`--metamorphic` compares a serial control with nine variations. They duplicate notifications, restart a client, lose a reply, add idle time, reverse independent edits, insert an unrelated write, add an observer, relocate the tree, or split streamed downloads into smaller chunks. Each variation must keep the same ordered revisions and parents for each original document. The comparison allows unrelated documents to commit in a different order.

`--lifecycle` keeps a reader offline with an edit while another writer commits `--rounds` revisions of the same document, reloads, deletes nine other files and reuses a deleted name. The reader must merge its change after reconnecting. A new reader verifies the result. The scheduled run uses 1,024 revisions to cross checkpoint and history page boundaries.

`coverage.json` counts each behavior once per successful program and gives a replay example. It includes planned combinations of edits, moves, restarts and outstanding uploads, plus actual transitions such as a recovered receipt, conflict, retry, history reset or committed sibling. `--guided` keeps the first seed fixed. Later choices favor less frequent operations and operations that previously exercised rare transitions. Fixed runs reorder groups of up to four seeds and cover the whole requested range. A timed run samples a fresh group of four. Every fifth ordinary guided attempt in a timed run can reuse an observed example with a new identity seed and stream chunk size. Replay a `neighbor-*` case from its saved `trace.json` because its actions depend on earlier results.

A timed campaign starts its monotonic clock after any requested corpus, race and sweep checks. Each generated seed runs to completion. `campaign.json` records elapsed time, attempted seeds, consecutive passes and final status. An assertion failure stops the timed run after automatic replay.

Each case saves `trace.json`, ordered observations in `events.jsonl`, and a result with the image ID, client bundle hash and cgroup counters. Each actor and worker incarnation receives its own deterministic UUID sequence. The runtime archive includes the client, CLI adapters, schedule driver, oracle and fault-probe sources. The manifest records the Node version and file digests.

Every failing case is repeated in a fresh sandbox. `reproduction.json` records both outcomes and whether the same assertion, settled heads and scheduled grants were observed. A divergence fails the campaign and retains both attempts. On failure the runner also saves the server image, server log, SQLite crash image, compiled probe when used, and client files. From the case directory run:

```sh
./replay.sh
```

Keep the artifact directory together. The script uses the archived runtime and checks its hashes, loads the saved Docker image if necessary, and uses the original memory budget. For a new build, pass the saved trace directly to the current runner:

```sh
node frontend/sync-fuzz/run.ts /path/to/trace.json
node frontend/sync-fuzz/run.ts --shrink /path/to/trace.json
```

The reducer tries removing actors and command blocks, shortening paths and file contents, and simplifying timing, gates and schedules. It validates each candidate and requires the same failure twice before accepting a reduction. Path substitutions update command references independently of file contents. The driver controls the boundaries named in a trace. OS scheduling and activity inside an uninstrumented operation can still vary between attempts.

## Concurrent histories and recovery

`--explore` checks a bounded reference model without calling the production text merger. Three offline writers each edit a different field in one of two notes. The third writer may instead move or delete an untouched note. This gives eight edit assignments and four namespace variants. Every save includes a private draft and undo before publication.

Each assignment runs once with concurrent starts and once with the first successful upload reply interrupted. The second run crashes the author again one to three times during recovery while other clients publish. A separate state machine consumes commits in order and checks identity, parent, author, membership of each merged revision and which operations remain pending. Both runs must reach the same logical result. `--all-orders` adds all six serialized writer orders for each assignment, for 96 programs in this group.

A further 24 histories cover edit versus deletion, rename versus edit or deletion, competing renames, binary edits and two deletions. Each case runs in both commit orders with and without a crash after the winning commit. The checker compares every committed prefix to the permitted sequences, including whether a surviving edit needs a fresh identity. These bounds cover the selected operations and commit orders. They do not enumerate every OS interleaving.

The reference traces set `"audit": true`. After a filesystem mutation or checkpoint save the worker waits for the driver to check recoverable copies of outstanding edits, including when the operation throws. An earlier dispatch cannot satisfy a later revert solely because the bytes match. After successful saves a separate reader checks the actual JSON or SQLite rows against the saved value. Once a durable checkpoint exists, a failed save must expose either the complete previous checkpoint or the complete attempted one. At sync-state callbacks the worker checks that files marked up to date agree with the latest observed checkpoint. A modeled merge can satisfy an ordinary obligation when its recorded inputs include the edit. Explicit `protect` still requires the original bytes. Audits can affect timing and do not sample inside a single syscall.

`--adapters` exercises native notifications across creation, interrupted rename, replacement and deletion without manual notifications. It also tests Node and CLI persistence with a prepared upload. On a disposable copy, the campaign removes the remote content hashes to reproduce the API v8 checkpoint shape. A separate copy receives a v8 configuration reply. The Node client rejects a checkpoint without content hashes. The CLI invalidates its remote table and requests a fresh snapshot. Both clients must reject the old server configuration and leave the pending upload intact. Recovery then continues on the matching server, including a peer edit during another restart. These are format and protocol fixtures, not an upgrade of a live older server.

`--endurance` repeats create, move, edit and delete on the same names with alternating authors and periodic restarts. Each empty-vault checkpoint checks the full accumulated history and rejects abandoned document rows or receipts. History verification costs grow with the number of generations.

`--mutation-matrix` accepts comma-separated defect labels or `all`. It runs private variants of the client against each successful control and writes `mutation-matrix.json` with a verdict and artifact path per scenario and defect. A surviving defect identifies a gap in that scenario. An unexpected failure never counts as detection. Use `--mutations` for the required suite where every targeted defect must be detected.

## Watcher and network timing

Generated programs use `"latency": "wan"`. Omit the field to run without simulated network delays. Each client delays HTTP requests and replies independently. WebSocket messages receive one-way delays and stay in order within each direction of a connection. The model samples 12–65 ms for a typical one-way trip and 100–250 ms for occasional slower delivery. The server still uses a local HTTP connection. These delays model message transit. They do not simulate TLS negotiation, bandwidth or packet loss.

A watcher notification can arrive immediately or 5–120 ms after the filesystem change. `watch A automatic` queues notifications for subsequent user writes, edits, renames and removals on a running device. `watch A manual` restores explicit `notify` control. Use `before watcher notify <path>` to hold discovery while another device changes the same document. An idle check drains notifications already queued on that client.

Each actor, worker incarnation and channel has its own seeded delay sequence. The trace preserves the seed and profile. The event log records the channel, ordinal and sampled milliseconds. Use gates for a specific ordering between watcher discovery, HTTP acknowledgments and WebSocket delivery.

## Power cuts

`powerloss server` kills the service, drops the live SQLite database, WAL, and shared-memory index, and installs the simulated durable files. The server stays off until `server start`. The driver retains its ledger of acknowledged writes. To observe durability directly, keep writers stopped and check `events` immediately after reboot, before a client can retry. The [before-flush](corpus/power-before-flush.ts) and [after-flush](corpus/power-after-flush.ts) scenarios check different recovered heads at the same transaction.

The Linux probe builds a separate disk image from the real SQLite file operations. Set the top-level scenario property `powerProfile` to select the storage behavior.

| Profile             | Bytes visible after reboot                                                                                                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `discard` (default) | A successful `fsync` or `fdatasync` atomically publishes the complete DB, WAL, or rollback-journal file. Later writes and truncations stay volatile.                                                                                                         |
| `sector-prefix`     | The same flush guarantee applies. Each successful positioned write also persists the portion within its first 512-byte sector. A write spanning several sectors can therefore be torn. An `after wal sector` or `after db sector` gate selects such a write. |

Both profiles assume a completed unlink survives. SQLite rebuilds its shared-memory index after reboot. A backup saves both the live files and their simulated durable image. The probe only runs in the disposable server container. The native media test checks the exact surviving bytes of an unaligned write, a truncation, a flush, and an unlink.

For a **client device**, use `flush A` while A is stopped to establish a durable checkpoint of its files and metadata. `powerloss A` kills its worker and discards changes since that checkpoint. The initial checkpoint is empty. The simulator restores the actor’s entire metadata directory alongside its files, including the Node checkpoint logs or the CLI database. With `sector-prefix`, a same-length, in-place update to the original file can also keep its first changed 512-byte sector. Atomic replacements recover the checkpoint’s directory entry and its original bytes. This client model samples the file at the cut. An unsent user edit remains an obligation of the oracle, so scenarios can demonstrate its loss. See the [client recovery scenario](corpus/client-power.ts).

## Scheduling and replay

A `schedule` window contains a mode and a list of `[actor, boundary]` pairs. Install it before triggering work, then use `drain` to wait for every selected occurrence. Each entry matches once. Repeated entries select successive occurrences on that actor. A timeout reports the next expected point and the points waiting for permission.

- `record` grants matching operations in arrival order. The runner updates `replay.json` before every grant in either mode, including the concrete operation matched by a wildcard. The runner repeats the recording in a fresh sandbox and writes both outcomes to `reproduction.json`. Replay checks the ordered grants and settled server heads. A reproduced failure must also raise the same assertion. Divergence fails the run. On failure the artifact retains the granted prefix, followed by the outstanding points in their declared order.
- `replay` grants matching operations in the listed order. A recorded entry also checks the observed operation. For PUTs the check includes a hash of the path, parent version, and content. The response boundary also includes its status and reply type. A mismatch fails the run.
- `deliver http PUT documents/*` lets the request reach the actual server and waits for the response and receipt capture before granting the next point. A separate `after http PUT documents/* 200` gate controls when the caller receives it. This permits B to commit second and receive its reply first. Scheduling only the two before-request points leaves the server free to choose their commit order.
- Filesystem, metadata, HTTP, and WebSocket send/receive gates can suspend individual operations. Native file checkpoints and WebSocket construction can hold the entire worker. `freeze A` before `start A` gives that worker a logical clock. `tick A 200` advances it by 200 ms. Polling, retries, heartbeats, receive deadlines, and HTTP timeouts follow that clock. Timers sharing a deadline fire in registration order. Use `before timer once 100`, `before timer repeat 15000`, or `before timer deadline 200` to defer a specific callback. A new worker starts on wall time unless frozen again.

The built-in matrix covers disjoint edits, overlapping replacements, binary replacements, deletion versus an unseen edit, independent same-path creations and concurrent deletions. Each workload uses all six orderings of two request deliveries and two replies that preserve each actor's program order. On an initialized vault, the four overlapping orders hold the first SQLite WAL sync until both requests have passed read-side preconditions. Six more schedules exercise first-time creation in an empty vault. A three-writer binary conflict adds all 90 orders of three deliveries and three client-visible replies. An additional 36 cases hold the first WAL sync until all three requests reach the server commit boundary, crossing every preparation order with every reply order. Each writer starts from the same version and the fresh reader must recover all three values. For custom traces, the runner enumerates lane-preserving orders and their Cartesian product across windows. Specifying `--max-schedules` bounds that enumeration. Truncating any window fails the campaign.

```sh
node frontend/sync-fuzz/run.ts --races
node frontend/sync-fuzz/run.ts --races path/to/scenario.ts --max-schedules 128
node frontend/sync-fuzz/run.ts path/to/replay.json
```

Replay controls the selected boundaries. Work between them uses real Node, Rust, SQLite, kernel, and network scheduling. Physical device firmware, arbitrary sector reordering, and thread interleavings inside an uninstrumented operation require additional instrumentation or another backend.

## Example

The client receives no acknowledgment in this scenario. The driver has already observed a successful server response when the client is killed.

```typescript
import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["start", "A"],
        ["settle"],
        ["arm", "A", "lost-ack", "after http PUT documents/* 200", "hold"],
        ["write", "A", "note.md", "first"],
        ["notify", "A", "note.md"],
        ["hit", "lost-ack"],
        ["write", "A", "note.md", "edited again"],
        ["kill", "A"],
        ["start", "A"],
        ["start", "reader"],
        ["settle"],
        ["events", 2],
        ["quiet"]
    ]
} satisfies Scenario;
```

The server commits the path and bytes together. Creating `note.md` and editing it once advances the vault head twice. After the restart, both clients and the server must contain `note.md = edited again`.

## Commands

Each row shows positional arguments. Optional arguments are in brackets. Actor names start with a letter. The name `server` selects the SQLite fault target. Paths are relative to the actor's private vault. File contents accept UTF-8 strings or an object with one canonical `base64` string. Each physical edit is separate from its host notification so the same program can express missed, delayed, duplicate, or reordered notifications. Only regular files sync. Use `disk` to check an actor’s empty directories explicitly.

| Command                                                                     | Effect                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `write A path bytes`, `atomic A path bytes`                                 | Write bytes directly or replace the file using a sibling temporary file and rename. Both work before joining and while dead, paused, offline, or held.                                                                                                                                                                                                                               |
| `edit A path from to`                                                       | Replace one unique substring in the actor's local copy. The oracle models the result as an authored write against the bytes the actor saw.                                                                                                                                                                                                                                           |
| `move A from to [replace]`, `remove A path`, `mkdir A path`, `rmdir A path` | Rename a file or subtree, unlink a file, create directories, or remove an empty directory. A move onto an occupied modeled destination needs the explicit `replace` argument.                                                                                                                                                                                                        |
| `competing-move A from to winningPath`                                      | Move a stale replica’s copy of a previously settled document after another device has proposed a winning path for that identity. The trace must order the winning publication first. Final convergence checks still require the original ID, exact bytes and paths.                                                                                                                  |
| `watch A native`, `watched A path`                                          | Start the production CLI watcher and require a matching host notification within ten seconds. Restarting the actor reinstalls the watcher.                                                                                                                                                                                                                                           |
| `compat A`                                                                  | Check older checkpoint and configuration fixtures while a deferred request remains prepared.                                                                                                                                                                                                                                                                                         |
| `monitor`                                                                   | Check the history and all running clients' checkpoint tables after settling an empty vault.                                                                                                                                                                                                                                                                                          |
| `notify A path [oldPath]`                                                   | Deliver the production client file-change notification, optionally with the old path so the client rescans both paths.                                                                                                                                                                                                                                                               |
| `start A`, `kill A`, `reload A`, `reset A`                                  | Start from the actor's current files and saved metadata, send SIGKILL, gracefully destroy and recreate the worker, or reset the running client's transports.                                                                                                                                                                                                                         |
| `pause A`, `resume A`, `settings A object`                                  | Change persisted sync settings or try a vault-name change. A symbolic `credential` of `valid` or `invalid` selects a sandbox credential for rotation tests.                                                                                                                                                                                                                          |
| `network A offline/online`, `cursor A object`, `message A object`           | Partition or reconnect an actor's HTTP and WebSocket transports, submit local cursor changes, or deliver a synthetic server WebSocket message. A newly started worker has a fresh network connection.                                                                                                                                                                                |
| `arm target tag pattern effect [nth]`, `hit tag`, `release tag`             | Arm a one-shot boundary, wait for evidence of the hit, and release a held target. Counts start at one. Killing a held process discards its suspended operation. An unfired rule fails the program.                                                                                                                                                                                   |
| `server kill/start`, `storage full/free`                                    | Kill or restart the real server on its existing filesystem. Storage scenarios use a bounded tmpfs and fill it to an observed ENOSPC. The runner never fills the host disk.                                                                                                                                                                                                           |
| `backup name`, `restore name [branch]`                                      | Copy or restore the DB directory, including WAL, while the server is stopped. Strict restore keeps every acknowledged-history obligation. Explicit `branch` switches the history oracle to the saved prefix for scenarios exercising the product's branch-recovery policy. Both retain the expected user files.                                                                      |
| `parallel [commands]`, `begin tag command`, `end tag [errorSubstring]`      | Race distinct actors' lifecycle or notification commands, or start a client action and join it later. This allows the script to manipulate a gate while the caller is waiting. An expected exception must actually occur and match.                                                                                                                                                  |
| `observe A`, `report A`, `idle A`                                           | Reset an actor's boundary counters, emit them, or await completion of its current sync attempt.                                                                                                                                                                                                                                                                                      |
| `settle [actors]`, `quiet`, `delta count`, `events count`                   | Require convergence; require convergence with zero or exactly the specified number of new events since the last settle; or assert the current absolute event count. A partial settle checks the selected clients and the server. Unpublished edits on omitted devices stay pending. Each replica keeps its own excluded files. Every program ends with a full settle or quiet check. |
| `protect A path`                                                            | Require the exact local edit to remain recoverable at controlled boundaries, even for a mergeable file.                                                                                                                                                                                                                                                                              |
| `checkpoint A`                                                              | Check that the persisted head and state tag still match the last settlement during a suspended download.                                                                                                                                                                                                                                                                             |
| `status A path expected`                                                    | Check sync status. `pending` accepts only syncing or awaiting confirmation.                                                                                                                                                                                                                                                                                                          |
| `presence A path expected`                                                  | Check a remote selection `[start, end]`, an outdated cursor (`stale`) or no cursor (`absent`).                                                                                                                                                                                                                                                                                       |
| `discard-sibling A source bytes`                                            | Require a unique conflict sibling of the source with the specified bytes, delete it and notify the running client.                                                                                                                                                                                                                                                                   |
| `prepared tag`                                                              | Check the held PUT against its durable document ID, request ID, parent, base state, path and content hash.                                                                                                                                                                                                                                                                           |
| `allow path bytes [authors]`                                                | Permit a possible intermediate value. For a partial merge list the contributing actors so the driver can check what each writer actually received.                                                                                                                                                                                                                                   |
| `revisions path sequences`                                                  | Require one of the given ordered lists of committed contents at this path between the previous and next settle. For example, `[["left", "both"], ["right", "both"]]` allows either writer first and requires exactly two revisions.                                                                                                                                                  |
| `displaced path occupied`                                                   | Require the losing file or directory component to receive a conflict suffix while the accepted path stays in place.                                                                                                                                                                                                                                                                  |
| `disk A tree`, `retain path bytes`, `expect path bytes`                     | Compare the complete local tree immediately (null denotes a directory), require a value to survive at its source or a new conflict sibling, or specify explicit policy-dependent final bytes. Generated programs derive expectations from user actions.                                                                                                                              |

## Fault boundaries

Client patterns match the entire label, with `*` matching arbitrary characters. `observe` and `report` expose the labels actually reached by that client. Examples:

| Boundary            | Examples                                                                                                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Filesystem methods  | `before fs read note.md`, `after fs rename old.md`, `before fs listFilesRecursively`. All methods crossing the injected filesystem interface have before/after points.                                                                                   |
| Native file effects | `native:staging:path`, `native:partial:path`, `native:copied:from->to`, `native:unlinked:from->to`, `native:before-unlink:path`. Arming a partial write splits the staging-file write in half. The previous destination stays visible until replacement. |
| Editor saves        | `native:text-read:path`, `native:stream-read:path`, `native:validated-replace:path`, `native:validated-unlink:path`. The last two gates let another process edit the destination after validation and before the filesystem operation resumes.           |
| Recovery            | `native:held-replace:path`, `native:held-unlink:path`, `native:archived:path`, `native:captured:path`, `native:installed:path`. A crash here exercises recovery of an interrupted local change.                                                          |
| Persistence         | `native:sqlite-doc`, `native:sqlite-before-commit`, `native:sqlite-after-commit`, `native:log-appended`, `native:log-synced`, `native:log-renamed`, `native:log-ready`.                                                                                  |
| Metadata            | `before metadata load`, `before metadata save`, `after metadata save`. An error after save models an unknown result with the new metadata already present.                                                                                               |
| HTTP                | `after http GET vault-snapshot 304`, `after http PUT documents/* 200`, `after http PUT documents/* 500`. Paths omit query strings.                                                                                                                       |
| WebSocket           | `before ws connect`, `before ws send handshake`, `before ws receive vaultChanged`.                                                                                                                                                                       |
| SQLite              | `before wal sync`, `after wal write`, `before db write`. The grammar is `before/after db/wal write/sync`. The test-only Linux interposer intercepts positioned writes and sync calls. One server rule may be outstanding.                                |

Use `disconnect A` to close only the WebSocket or `elapse milliseconds` to let real retry and timeout timers run. The `"defer"` effect suspends one HTTP, filesystem, or metadata promise and leaves the actor free to handle other events until `release`. Client effects also include `"hold"` and `{"error":"EIO"}` with an arbitrary error code. Before-request, delivery, and after-response HTTP boundaries support synthetic responses, for example `{"status":503,"body":"busy"}`. A before-HTTP rule can duplicate a request. WebSocket send/receive rules accept `"drop"` and `"duplicate"`. Server rules support hold, EIO, or ENOSPC. Holding a client suspends its JavaScript process at the boundary. Holding a server syscall blocks that calling thread. A server crash at a WAL gate is a process failure; the OS may retain dirty pages.

The crash sweep measures first publication, recovery of a conflicting binary edit, remote replacement and deletion, and a three-way rotation of occupied file paths. It replays each observed client filesystem, metadata, native and HTTP boundary, including repeated occurrences, with a process death followed by a fresh reader. Each interrupted run must reproduce the uninterrupted run's normalized revision history. The sweep also cuts halfway through staged writes. Targeted cases interrupt checkpoint log rotation, SQLite transactions, streaming transfers, changes to ignore rules, backup recovery and capture of a concurrent editor save. The measured client uses a frozen clock and waits for WebSocket disconnection and its sync attempt before profiling. Separate scenarios cover timer callbacks, WebSocket delivery, server WAL writes and device power loss.

## What a pass establishes

- The oracle checks every selected replica’s file paths and bytes, document identity across settled moves, and persisted `headEventId`, `stateTag`, `remoteDocs`, and outstanding receipts. For each materialized, eligible document it also checks the local path, base path and version, base content hash and version, observed hash, and completion of any pending merge. A settle requires two observations of the same head and an empty in-flight map. The final settle also rejects abandoned staging files.
- The driver reconstructs the manifest for each delivered snapshot from the ordered writes, renames and deletions. It compares all document metadata, checks conditional responses against their request cache tags, and checks resets against known branch tags. A delivered download must match its immutable document, version and bytes. Uploads must refer to a tag previously delivered to the submitting actor, with no parent newer than that checkpoint. An acknowledgement lost in transit does not teach the actor its tag.
- In audited runs the driver also asks for upload status at the preceding checkpoint and at the commit when those tags are available. For a missing predecessor tag it uses the original request's base. It checks both receipt visibility and whether the document had any content at the queried checkpoint.
- The driver checks submitted contents against eligible user edits and permitted merge results at dispatch. For another writer’s edits it checks the submitting replica’s local files and completed downloads by path and hash. Merged outputs require evidence of their contributing saves, including those delivered together in a previously merged revision. Explicit revision sequences provide an additional check. Upload and cursor attribution also use the worker’s session identity.
- Committed renames and deletions must match user actions that preceded the first observed dispatch, even if a receipt was lost. Several moves can collapse into one. Replacing an occupied target can both remove the target and move the source. The same move cannot justify a later round trip. At the final checkpoint it looks up content and metadata requests by their original request parameters, reads paginated history and trash, and compares immutable bytes, author, device and receipt metadata. It follows request parents back from live and deleted documents, then replays paths in commit order to check ownership and alias collisions. Every event must be explained. This assumes an initially empty test vault that retains deletions throughout the run.
- The harness flags a seventh identical successful download or conflict for an actor without intervening progress. It also flags a thirteenth conflict for the same actor and document even when requests change. Audited workers reject a thirteenth visit to a logical checkpoint at the same head, ignoring request IDs. A commit on the same document, a local change at the affected path, or a relevant recovery boundary can restart the count. Changes to the overall vault head and unrelated edits leave the count intact. This is a regression threshold for these scenarios. It gives no general bound on retries during an outage.
- Each writer's contributions at a path must form an ordered subsequence of their offered saves. A merge may carry forward an unchanged contribution. Writers can interleave, and saves can coalesce. An older draft can reappear only after a new save of those bytes. Partial settlements keep pending edits in the same window.
- At controlled pauses, restarts and other observation points the driver checks pending edits for a recoverable copy on disk, in a recoverable filesystem operation or in a confirmed server version since the edit. Automatic checks allow modeled merges. `protect` requires exact bytes. These samples cannot rule out disappearance between observations.
- A successful overwrite can supersede the bytes the author saw. Binary conflicts must keep the first accepted value at the original path and preserve competing edits in siblings. A move can preserve an empty or duplicate document through its recorded filesystem identity. Without that identity, the fallback requires unique nonempty contents.
- The general text model uses `reconcile-text` for eligible Markdown and text files up to 16 KiB. Structured edits use independently rendered frontmatter, headings, tasks, links, tables and fenced code, with repeated passages, Unicode and both newline styles. A writer may save two nonadjacent fields together. The oracle checks intermediate revisions for each possible commit order, including all six orders of three disjoint edits. Other histories rely on eligible values, final inventories and explicit `events` or `delta` assertions. A pass cannot establish the intended meaning of an arbitrary free-form merge.
- The default memory budget is **32,000,000 bytes**. Each scenario has a private cgroup with a 30,000,000-byte hard limit, swap disabled, and the production default SQLite pool. A keeper retains the cgroup across server deaths. A sibling container reads the kernel's lifetime `memory.peak` and OOM counters after the scenario, including on failure. Cache, the keeper, storage filler, and in-container control processes are charged. Host-side client/oracle memory is outside the measurement. `--budget BYTES` adjusts the assertion and hard limit together.

## Regression and coverage bounds

Outside Docker, the adapter tests compare seeded histories against the in-memory client using the Node filesystem and the web vault with simulated IndexedDB. The browser suite also reopens a real IndexedDB vault offline in Chromium and WebKit. It compares each local save, the peer's revision and the merged revision with independently constructed text. Another browser case withholds a committed upload reply and aborts an IndexedDB transaction during recovery in a new tab. It checks the pending indicator, both immutable revisions, the original identity and the absence of extra writes after reload.

`--corpus` includes the saved witnesses. It checks interrupted copy/unlink, an edit made during that interruption, concurrent binary edits, and local changes at the last instrumented write and delete boundaries. Before a shutdown followed by restore, the driver checks the branch about to be discarded against its own receipts and history. An explicit branch restore then resumes checking from the saved ledger. A separate Rust test exercises trash expiration while retaining upload receipts and a live file at a reused name. Ordinary restarts retain acknowledged-history obligations.

The two-writer matrix enumerates 42 schedules and the three-writer matrix enumerates 90 delivery/reply schedules plus 36 simultaneous-preparation schedules. The client property test also enumerates 900 ordered pairs across all ranges on a three-scalar Unicode base, each with an empty, single-scalar or two-scalar replacement. The transport property test also checks all 12 relative orders of headers, body completion, timeout and session pause against eight HTTP outcomes. The generated campaign varies client inventories, fault sequences and merge inputs. These counts describe the modeled boundaries. Physical device behavior, unbounded histories and all editor or OS interleavings require additional models.
