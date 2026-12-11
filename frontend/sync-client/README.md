# Sync client (API v5)

`SyncClient` is the public entry point. It connects host and WebSocket events
to an internal `Syncer`, whose serialized reconciliation loop synchronizes
document UUIDs, paths, and content. Disk scans establish local files (using persisted
`DocState.fingerprint` values to skip re-reading unchanged files); conditional
`GET /vault-snapshot` (`If-None-Match` / `304 Not Modified`) establishes remote
state, and atomic `PUT /documents/{id}` commits local changes. Unique-hash move
inference preserves identities across local moves, while WebSocket
`vaultChanged` notifications and optional polling wake the loop.

## Main boundaries

| Boundary         | Start here                                                                                                     | Responsibility                                                                                                                                                              |
| ---------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client           | [`sync-client.ts`](src/sync-client.ts)                                                                         | Public API, lifecycle, settings changes, and wiring for transports and cursors.                                                                                             |
| Sync loop        | [`syncer.ts`](src/sync-operations/syncer.ts), [`sync-pass.ts`](src/sync-operations/sync-pass.ts)               | Coalesces requests, tracks dirty paths and sync status, schedules retries and polling, and runs each reconciliation pass.                                                   |
| State & policy   | [`store.ts`](src/persistence/store.ts)                                                                         | Single serialized owner of settings, ignore/size rules, and `SyncState` (`DocState` with persisted `fingerprint`, `remoteDocs`, `stateTag`, and `inFlight` receipts).       |
| Network          | [`sync-service.ts`](src/services/sync-service.ts), [`websocket-manager.ts`](src/services/websocket-manager.ts) | HTTP API client with cached/validated server config and `ETag` / `If-None-Match` conditional snapshots; reconnecting WebSocket transport with ping/receive-deadline checks. |
| Decisions        | [`manifest.ts`](src/sync-operations/manifest.ts), [`content.ts`](src/sync-operations/content.ts)               | Pure 3-way path reconciliation (conflict names, exclusions), up-to-date checks, and content merge/diff decisions (`PushContent::Diff`).                                     |
| Local scan       | [`local-scan.ts`](src/sync-operations/local-scan.ts)                                                           | Disk observer using `DocState.fingerprint` to skip reading unchanged files, unique-hash move inference, and `pendingMerge` recovery.                                        |
| Uploads          | [`upload.ts`](src/sync-operations/upload.ts)                                                                   | Read-only-on-disk atomic `PUT /documents/{id}` (delete-first, cycle-breaking topological order) with `requestId` reuse on retries.                                          |
| File application | [`file-apply.ts`](src/file-operations/file-apply.ts)                                                           | Four-phase filesystem application (in-place updates, deletes, cycle-safe renames, new files) with `pendingMerge` receipts for 3-way text merges.                            |
| Presence         | [`cursor-tracker.ts`](src/sync-operations/cursor-tracker.ts)                                                   | Synchronous, in-memory collaborative cursor tracking with zero disk I/O and zero timers while idle.                                                                         |

## Verification

From `frontend/`:

```sh
npm run check -w sync-client
npm run test -w sync-client
npm run build -w sync-client
```

Unit tests under `test/` mirror the decision and adapter boundaries. Protocol
types under `src/services/types/` are generated from Rust.
