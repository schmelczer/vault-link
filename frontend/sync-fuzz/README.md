# Sync fault scenarios

A scenario is a TypeScript module exporting a typed sequence of user actions and failure boundaries. Saved traces use JSON so they can be replayed as data. Each client runs the built sync-client in a separate, killable Node process with the shared Node filesystem and JSON metadata adapters. A private release server uses SQLite in a Linux Docker container. The driver owns the expected files, the accepted-request ledger, and the fault controls outside those processes.

## Run

Use Node 25 and a Linux Docker engine with cgroup v2. On macOS with Colima, set `DOCKER_CONTEXT=colima` for the runner if needed. From the repository root:

```sh
(cd frontend && npm ci --workspace sync-client --workspace local-client-cli && npm run build --workspace sync-client)
frontend/node_modules/.bin/tsc -p frontend/sync-fuzz
node --test frontend/sync-fuzz/*.test.ts
bash frontend/sync-fuzz/test-media.sh
node frontend/sync-fuzz/run.ts --corpus --cases 4 --seed 42
node frontend/sync-fuzz/run.ts --sweep
node frontend/sync-fuzz/run.ts --races
node frontend/sync-fuzz/run.ts --duration-seconds 14400 --artifacts /tmp/vault-link-soak
node frontend/sync-fuzz/run.ts --cases 1 --seed 360 --clients 6 --join-files 28 --file-bytes 32768
```

`--cases` chooses the number of generated programs, `--rounds` the number of edit/fault rounds per program. The initial client seeds a shared note. The other clients bring their own inventories and start concurrently. The final reader joins with empty disk and metadata. Omitting the seed picks a fresh one and prints it. The runner builds the server image from the checkout. `SYNC_FUZZ_IMAGE` selects a previously built release image. Server syscall scenarios also use the C compiler in the Dockerfile's Linux builder image.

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

The reducer deletes command blocks and requires the same failing command and assertion. The driver controls the boundaries named in a trace. OS scheduling and activity inside an uninstrumented operation can still vary between attempts.

## Watcher and network timing

Generated programs use `"latency": "wan"`. Saved traces without that field retain their original timing. Each client delays HTTP requests and replies independently. WebSocket messages receive one-way delays and stay in order within each direction of a connection. The model samples 12–65 ms for a typical one-way trip and 100–250 ms for occasional slower delivery. The server still uses a local HTTP connection. These delays model message transit. They do not simulate TLS negotiation, bandwidth or packet loss.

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

For a **client device**, use `flush A` while A is stopped to establish a durable checkpoint of its files and metadata. `powerloss A` kills its worker and discards changes since that checkpoint. The initial checkpoint is empty. The checkpoint supplies the recovered namespace and metadata. With `sector-prefix`, a same-length, in-place update to the original file can also keep its first changed 512-byte sector. Atomic replacements recover the checkpoint’s directory entry and its original bytes. This client model samples the file at the cut. An unsent user edit remains an obligation of the oracle, so scenarios can demonstrate its loss. See the [client recovery scenario](corpus/client-power.ts).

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

Replay controls the selected boundaries. Work between them uses real Node, Rust, SQLite, kernel, and network scheduling. Obsidian editor events, physical device firmware, arbitrary sector reordering, and thread interleavings inside an uninstrumented operation require additional instrumentation or another backend.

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

API v5 commits the path and bytes together. Creating `note.md` and editing it once advances the vault head twice. After the restart, both clients and the server must contain `note.md = edited again`. When replaying older traces, update any gates on retired endpoints and counts that assumed a separate path publication.

## Commands

Each row shows positional arguments. Optional arguments are in brackets. Actor names start with a letter. The name `server` selects the SQLite fault target. Paths are relative to the actor's private vault. File contents accept UTF-8 strings or an object with one canonical `base64` string. Each physical edit is separate from its host notification so the same program can express missed, delayed, duplicate, or reordered notifications. Only regular files sync. Use `disk` to check an actor’s empty directories explicitly.

| Command                                                                     | Effect                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `write A path bytes`, `atomic A path bytes`                                 | Write bytes directly or replace the file using a sibling temporary file and rename. Both work before joining and while dead, paused, offline, or held.                                                                                                                                                                                                                               |
| `edit A path from to`                                                       | Replace one unique substring in the actor's local copy. The oracle models the result as an authored write against the bytes the actor saw.                                                                                                                                                                                                                                           |
| `move A from to [replace]`, `remove A path`, `mkdir A path`, `rmdir A path` | Rename a file or subtree, unlink a file, create directories, or remove an empty directory. A move onto an occupied modeled destination needs the explicit `replace` argument.                                                                                                                                                                                                        |
| `competing-move A from to winningPath`                                      | Move a stale replica’s copy of a previously settled document after another device has proposed a winning path for that identity. The trace must order the winning publication first. Final convergence checks still require the original ID, exact bytes and paths.                                                                                                                  |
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
| `disk A tree`, `retain path bytes`, `expect path bytes`                     | Compare the complete local tree immediately (null denotes a directory), require a value to survive at its source or a new conflict sibling, or specify explicit policy-dependent final bytes. Generated programs derive expectations from user actions.                                                                                                                              |

## Fault boundaries

Client patterns match the entire label, with `*` matching arbitrary characters. `observe` and `report` expose the labels actually reached by that client. Examples:

| Boundary            | Examples                                                                                                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Filesystem methods  | `before fs read note.md`, `after fs rename old.md`, `before fs listFilesRecursively`. All methods crossing the injected filesystem interface have before/after points.                                                                                   |
| Native file effects | `native:staging:path`, `native:partial:path`, `native:copied:from->to`, `native:unlinked:from->to`, `native:before-unlink:path`. Arming a partial write splits the staging-file write in half. The previous destination stays visible until replacement. |
| Metadata            | `before metadata load`, `before metadata save`, `after metadata save`. An error after save models an unknown result with the new metadata already present.                                                                                               |
| HTTP                | `after http GET vault-snapshot 304`, `after http PUT documents/* 200`, `after http PUT documents/* 500`. Paths omit query strings.                                                                                                                       |
| WebSocket           | `before ws connect`, `before ws send handshake`, `before ws receive vaultChanged`.                                                                                                                                                                       |
| SQLite              | `before wal sync`, `after wal write`, `before db write`. The grammar is `before/after db/wal write/sync`. The test-only Linux interposer intercepts positioned writes and sync calls. One server rule may be outstanding.                                |

Use `disconnect A` to close only the WebSocket or `elapse milliseconds` to let real retry and timeout timers run. The `"defer"` effect suspends one HTTP, filesystem, or metadata promise and leaves the actor free to handle other events until `release`. Client effects also include `"hold"` and `{"error":"EIO"}` with an arbitrary error code. Before-request, delivery, and after-response HTTP boundaries support synthetic responses, for example `{"status":503,"body":"busy"}`. A before-HTTP rule can duplicate a request. WebSocket send/receive rules accept `"drop"` and `"duplicate"`. Server rules support hold, EIO, or ENOSPC. Holding a client suspends its JavaScript process at the boundary. Holding a server syscall blocks that calling thread. A server crash at a WAL gate is a process failure; the OS may retain dirty pages.

The crash sweep measures first publication, recovery of a conflicting binary edit, and a three-way rotation of occupied file paths. It replays each observed client filesystem, metadata, native and HTTP boundary, including repeated occurrences, with a process death followed by a fresh reader. It also cuts halfway through staged writes. The measured client uses a frozen clock and waits for WebSocket disconnection and its sync attempt before profiling. Separate scenarios cover timer callbacks, WebSocket delivery, server WAL writes and device power loss.

## What a pass establishes

- The oracle checks every selected replica’s file paths and bytes, document identity across settled moves, and persisted `headEventId`, `stateTag`, `remoteDocs`, and outstanding receipts. For each materialized, eligible document it also checks the local path, base path and version, base content hash and version, observed hash, and completion of any pending merge. A settle requires two observations of the same head and an empty in-flight map.
- The server checker reads the live snapshot and immutable content, orders captured `Accepted` and `Deleted` replies by version, and checks their paths, CAS parents, bytes, and final membership. Known paths must coexist at each observed commit, including directory and case aliases. Exact retries must preserve the original receipt, with the protocol exception for superseded renames. When a crash hides a reply, the checker uses document history to verify that a rename retained its previous content version. Unobserved mutations can limit what it can prove about intermediate paths. Strict restores also check for a regressed head or a changed snapshot at the same head.
- A successful overwrite can supersede the bytes the author saw. Concurrent edits to the same mergeable text document must converge on one file. The oracle computes expected bytes with `reconcile-text` from the authored inputs. The race fixtures also specify exact outcomes for competing deadlines and edits to separate paragraphs. Binary conflicts and collisions between independently created documents require both versions to survive. Older `retain bytes` commands infer the source from the authored history when unambiguous. Exact inventory checks reject additional copies beyond the modeled recovery files. Explicit `events` and `delta` checks detect extra mutations under new request IDs where the expected event count is known.
- The default memory budget is **32,000,000 bytes**. Each scenario has a private cgroup with a 30,000,000-byte hard limit, swap disabled, and the production default SQLite pool. A keeper retains the cgroup across server deaths. A sibling container reads the kernel's lifetime `memory.peak` and OOM counters after the scenario, including on failure. Cache, the keeper, storage filler, and in-container control processes are charged. Host-side client/oracle memory is outside the measurement. `--budget BYTES` adjusts the assertion and hard limit together.

## Regression and coverage bounds

`--corpus` includes the saved witnesses. It checks interrupted copy/unlink, an edit made during that interruption, concurrent binary edits, and local changes at the last instrumented write and delete boundaries. An intentional backup restore starts a separate history only when the scenario requests it. Ordinary restarts retain acknowledged-history obligations.

The two-writer matrix enumerates 42 schedules and the three-writer matrix enumerates 90 delivery/reply schedules plus 36 simultaneous-preparation schedules. The client property test also enumerates 900 ordered pairs across all ranges on a three-scalar Unicode base, each with an empty, single-scalar or two-scalar replacement. The transport property test also checks all 12 relative orders of headers, body completion, timeout and session pause against eight HTTP outcomes. The generated campaign varies client inventories, fault sequences and merge inputs. These counts describe the modeled boundaries. Physical device behavior, unbounded histories and all editor or OS interleavings require additional models.
