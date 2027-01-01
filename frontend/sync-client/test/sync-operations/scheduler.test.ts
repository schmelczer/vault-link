import { testId } from "../values";
import {
    parseRequestId,
    parseStateTag,
    parseVaultUpdateId,
    parseRelativePath
} from "../../src/domain";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { SyncError } from "../../src/errors/errors";
import {
    type ClientFixture,
    createClientFixture as fixture,
    bytes,
    setSyncBase,
    vaultDoc
} from "../test-helpers";
import { CursorTracker } from "../../src/sync-operations/cursor-tracker";
import { WebSocketManager } from "../../src/services/websocket-manager";
import { DocumentSyncStatus, SyncAttemptStatus } from "../../src/sync-client";

async function pauseAt(
    { client, disk }: ClientFixture,
    matches: (label: string) => boolean
): Promise<void> {
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();

    disk.boundary = async (label): Promise<void> => {
        if (matches(label)) {
            entered.resolve(undefined);
            await resume.promise;
        }
    };

    await entered.promise;
    const paused = client.setSettings({ isSyncEnabled: false });

    // Let the lifecycle lock issue cancellation before releasing this operation.
    await setImmediate();
    resume.resolve(undefined);
    await paused;
}

describe("Scheduling and status", () => {
    it("pauses between reads and rescans dirty paths with unchanged fingerprints on resume", async (context) => {
        const vault = await fixture({ "a.md": "a", "b.md": "b" });
        const { disk, client } = vault;
        context.after(async () => client.destroy());
        await client.start();

        const reads = context.mock.method(disk, "read");
        const paused = pauseAt(
            vault,
            (label) => label === "read:snapshot:a.md"
        );

        client.syncLocallyUpdatedFiles(["a.md", "b.md"]);
        await paused;

        assert.equal(client.syncAttemptStatus, SyncAttemptStatus.IDLE);
        assert.equal(reads.mock.callCount(), 1);

        reads.mock.resetCalls();
        await client.setSettings({ isSyncEnabled: true });

        assert.deepEqual(
            reads.mock.calls.map((call) => call.arguments[0]),
            ["a.md", "b.md"]
        );
        assert.equal(client.syncAttemptStatus, SyncAttemptStatus.IDLE);
    });

    it("commits the previous upload when paused while hashing the next file", async (context) => {
        const uploads: string[] = [];
        const vault = await fixture(
            { "a.md": "one", "b.md": "two" },
            {
                observePut: (id) => {
                    uploads.push(id);
                }
            }
        );
        const { client, persistence } = vault;
        context.after(async () => client.destroy());
        const paused = pauseAt(
            vault,
            (label) =>
                uploads.length === 1 && label.startsWith("read:snapshot:")
        );

        await Promise.all([client.start(), paused]);

        const state = persistence.snapshot().sync;

        assert.deepEqual(Object.keys(state?.remoteDocs ?? {}), uploads);
        assert.equal(uploads.length, 1);
        assert.equal(state?.inFlight, undefined);

        await client.setSettings({ isSyncEnabled: true });

        assert.equal(new Set(uploads).size, 2);
        assert.equal(uploads.length, 2);
    });

    it("finishes a journaled deletion on pause and resumes the rest after a restart", async (context) => {
        const vault = await fixture(
            {
                "a.md": { id: "a", text: "one" },
                "b.md": { id: "b", text: "two" }
            },
            {
                getVaultSnapshot: async () => ({
                    headEventId: 4,
                    stateTag: "4:h",
                    documents: []
                })
            },
            (state) => {
                state.headEventId = parseVaultUpdateId(2);
                state.stateTag = parseStateTag("2:h");
                setSyncBase(state, vaultDoc("a", "a.md", 1, "one"));
                setSyncBase(state, vaultDoc("b", "b.md", 2, "two"));
            }
        );
        context.after(async () => vault.client.destroy());

        const { client, disk, persistence } = vault;
        const paused = pauseAt(
            vault,
            (label) => label === "before:unlink:a.md"
        );

        await Promise.all([client.start(), paused]);

        const state = persistence.snapshot().sync;

        assert.deepEqual([...disk.userFiles().keys()], ["b.md"]);
        assert.equal(client.history.entries[0]?.details.relativePath, "a.md");
        assert.ok(state);
        assert.equal(state.inFlight, undefined);
        assert.equal(state.docs[testId("a")], undefined);
        assert.equal(state.pendingStateTag, "4:h");
        assert.equal(state.headEventId, 2);

        await client.destroy();
        const reopened = await vault.recreateClient();
        await reopened.start();
        await reopened.setSettings({ isSyncEnabled: true });

        assert.equal(disk.userFiles().size, 0);
        assert.equal(persistence.snapshot().sync?.stateTag, "4:h");
        assert.equal(persistence.snapshot().sync?.pendingStateTag, undefined);
        assert.equal(reopened.history.stats.success, 1);
    });

    for (const read of ["stat", "snapshot"]) {
        it(`rescans a file that disappears before ${read} within the same attempt`, async (context) => {
            const { client, disk } = await fixture({ "gone.md": "old" });
            context.after(async () => client.destroy());
            const statuses: SyncAttemptStatus[] = [];
            client.onSyncAttemptStatusChanged.add((status) =>
                statuses.push(status)
            );
            const list = context.mock.method(disk, "listFilesRecursively");

            disk.boundary = async (label): Promise<void> => {
                if (label === `read:${read}:gone.md`) {
                    await disk.userDelete("gone.md");
                }
            };

            await client.start();

            assert.equal(list.mock.callCount(), 2);
            assert.equal(client.documentCount, 0);
            assert.deepEqual(statuses, [
                SyncAttemptStatus.SYNCING,
                SyncAttemptStatus.IDLE
            ]);
        });
    }

    it("delays a repeated local race and retries pending edits when the timer fires", async (context) => {
        context.mock.timers.enable({ apis: ["setTimeout"] });
        const { client, disk } = await fixture({ "note.md": "old" });
        context.after(async () => client.destroy());
        await client.setSettings({ networkRetryIntervalMs: 100 });
        await client.start();

        const list = context.mock.method(
            disk,
            "listFilesRecursively",
            async () => ({
                files: [{ path: "missing.md" }],
                blocked: []
            }),
            { times: 2 }
        );

        await disk.userWrite("note.md", bytes("new"));
        // Include a new path so this exercises the listing race.
        client.syncLocallyUpdatedFiles(["note.md", "missing.md"]);
        await assert.rejects(
            client.waitUntilFinished(),
            SyncError.localChange("missing.md")
        );
        context.mock.timers.tick(99);

        assert.equal(list.mock.callCount(), 2);
        assert.equal(client.syncAttemptStatus, SyncAttemptStatus.FAILED);
        assert.equal(
            client.getDocumentSyncingStatus("note.md"),
            DocumentSyncStatus.SYNCING
        );

        context.mock.timers.tick(1);
        await client.waitUntilFinished();

        assert.equal(client.syncAttemptStatus, SyncAttemptStatus.IDLE);
        assert.equal(
            client.getDocumentSyncingStatus("note.md"),
            DocumentSyncStatus.UP_TO_DATE
        );
    });

    for (const headEventId of [0, 1]) {
        it(`backs off at an unchanged snapshot when a conflict reports head ${headEventId}`, async (context) => {
            context.mock.timers.enable({ apis: ["setTimeout"] });
            const requests: string[] = [];
            const { client } = await fixture(
                { "note.md": "edit" },
                {
                    putDocument: async (id, request) => {
                        requests.push(request.requestId);

                        return requests.length <= 2
                            ? { type: "Conflict", headEventId }
                            : {
                                  type: "Accepted",
                                  stateTag: "1:h",
                                  document: vaultDoc(id, "note.md", 1, "edit")
                              };
                    }
                }
            );
            context.after(async () => client.destroy());
            await client.setSettings({ networkRetryIntervalMs: 100 });

            await assert.rejects(
                client.start(),
                /Repeated upload conflict.*note\.md/u
            );
            context.mock.timers.tick(99);

            assert.equal(requests.length, 2);
            assert.equal(client.syncAttemptStatus, SyncAttemptStatus.FAILED);

            context.mock.timers.tick(1);
            await client.waitUntilFinished();

            assert.equal(requests.length, 3);
            assert.equal(new Set(requests).size, 3);
            assert.equal(client.syncAttemptStatus, SyncAttemptStatus.IDLE);
        });
    }

    it("retries immediately while each conflict advances the server checkpoint", async (context) => {
        let head = 0;
        const { client } = await fixture(
            { "note.md": "edit" },
            {
                getVaultSnapshot: async () => ({
                    headEventId: head,
                    stateTag: head === 0 ? "0:empty" : head + ":h",
                    documents: []
                }),
                putDocument: async (id) => {
                    head++;
                    if (head < 3) {
                        return { type: "Conflict", headEventId: head };
                    }

                    return {
                        type: "Accepted",
                        stateTag: "3:h",
                        document: vaultDoc(id, "note.md", 3, "edit")
                    };
                }
            }
        );
        context.after(async () => client.destroy());

        await client.start();

        assert.equal(head, 3);
        assert.equal(client.syncAttemptStatus, SyncAttemptStatus.IDLE);
    });

    it("rescans distinct disappearing paths in the same attempt", async (context) => {
        const { client, disk } = await fixture({});
        context.after(async () => client.destroy());
        const missing = ["a.md", "b.md"];
        const list = context.mock.method(
            disk,
            "listFilesRecursively",
            async () => {
                const path = missing.shift();

                return {
                    files: path === undefined ? [] : [{ path }],
                    blocked: []
                };
            }
        );

        await client.start();

        assert.equal(list.mock.callCount(), 3);
        assert.equal(client.syncAttemptStatus, SyncAttemptStatus.IDLE);
    });

    it("reports a read failure without retrying it as a disappearing file", async (context) => {
        const { client, disk } = await fixture({ "locked.md": "text" });
        context.after(async () => client.destroy());
        const denied = Object.assign(new Error("Permission denied"), {
            code: "EACCES"
        });
        const read = context.mock.method(disk, "read", async () => {
            throw denied;
        });

        await assert.rejects(
            client.start(),
            (error: unknown) =>
                error instanceof SyncError && error.cause === denied
        );

        assert.deepEqual(client.lastFailure, {
            kind: "storage",
            action: "checkPermissions",
            retry: "automatic"
        });
        assert.equal(read.mock.callCount(), 1);
        assert.equal(client.syncAttemptStatus, SyncAttemptStatus.FAILED);
    });

    it("publishes the committed cursor version without waiting for another selection or heartbeat", async (context) => {
        const { client, disk } = await fixture({ "note.md": "old" });
        context.after(async () => client.destroy());
        const sent = context.mock.method(
            WebSocketManager.prototype,
            "updateLocalCursors"
        );

        await client.start();
        client.updateLocalCursors({ "note.md": [{ start: 2, end: 2 }] });

        await disk.userWrite("note.md", bytes("edited"));
        client.syncLocallyUpdatedFiles(["note.md"]);
        await client.waitUntilFinished();

        assert.equal(
            client.getDocumentSyncingStatus("note.md"),
            DocumentSyncStatus.UP_TO_DATE
        );
        assert.deepEqual(
            sent.mock.calls.map(
                ({ arguments: [message] }) =>
                    message.documentsWithCursors[0]?.vaultUpdateId
            ),
            [1, null, 2]
        );
    });

    it("coalesces cursor refreshes for a burst of local notifications", async (context) => {
        const { client, disk } = await fixture({});
        context.after(async () => client.destroy());
        await client.start();

        const refresh = context.mock.method(CursorTracker.prototype, "refresh");
        const scan = context.mock.method(disk, "listFilesRecursively");

        for (let i = 0; i < 100; i++) {
            client.syncLocallyUpdatedFiles([i + ".md"]);
        }

        await client.waitUntilFinished();

        assert.equal(scan.mock.callCount(), 1);
        // Once when the batch becomes dirty and once when it settles.
        assert.equal(refresh.mock.callCount(), 2);
    });

    it("marks every path of a batch dirty immediately and scans it once", async (context) => {
        const { client, disk } = await fixture({ "a.md": "a", "b.md": "b" });
        context.after(async () => client.destroy());
        await client.start();

        const scan = context.mock.method(disk, "listFilesRecursively");
        const read = context.mock.method(disk, "read");
        const files = new Set(["a.md", "b.md"]);

        client.syncLocallyUpdatedFiles(files);

        for (const path of files) {
            assert.equal(
                client.getDocumentSyncingStatus(path),
                DocumentSyncStatus.SYNCING
            );
        }

        await client.waitUntilFinished();

        assert.equal(scan.mock.callCount(), 0);
        assert.deepEqual(
            read.mock.calls.map((call) => call.arguments[0]),
            [...files]
        );

        for (const path of files) {
            assert.equal(
                client.getDocumentSyncingStatus(path),
                DocumentSyncStatus.UP_TO_DATE
            );
        }
    });

    it("keeps polling for missed edits during continuous targeted syncs", async (context) => {
        context.mock.timers.enable({ apis: ["setTimeout"] });
        const writes: string[] = [];
        const { client, disk } = await fixture(
            { "a.md": "old", "b.md": "other" },
            {
                observePut: (_, request) => {
                    if (request.path !== null) {
                        writes.push(request.path);
                    }
                }
            }
        );
        context.after(async () => client.destroy());
        await client.setSettings({ syncIntervalMs: 1000 });
        await client.start();
        writes.length = 0;
        const scan = context.mock.method(disk, "listFilesRecursively");

        for (let pass = 1; pass <= 2; pass++) {
            await disk.userWrite("b.md", bytes("missed " + pass));
            context.mock.timers.tick(500);
            await disk.userWrite("a.md", bytes("notified " + pass));
            client.syncLocallyUpdatedFiles(["a.md"]);
            await client.waitUntilFinished();

            assert.equal(scan.mock.callCount(), pass - 1);

            // Coalesce another targeted notification with the poll deadline.
            client.syncLocallyUpdatedFiles(["a.md"]);
            context.mock.timers.tick(500);
            await client.waitUntilFinished();

            assert.equal(scan.mock.callCount(), pass);
        }

        assert.deepEqual(writes, ["a.md", "b.md", "a.md", "b.md"]);

        await client.setSettings({ isSyncEnabled: false });
        context.mock.timers.tick(1000);

        assert.equal(scan.mock.callCount(), 2);
    });

    for (const status of [403, 503]) {
        it(`respects HTTP ${status} retry policy when the poll expires during a remote sync`, async (context) => {
            context.mock.timers.enable({ apis: ["setTimeout"] });
            const entered = Promise.withResolvers<undefined>();
            const reply = Promise.withResolvers<Response>();
            let snapshots = 0;
            const { client, disk, emitServerMessage } = await fixture(
                { "note.md": "note" },
                {
                    getVaultSnapshot: async () => {
                        if (++snapshots === 2) {
                            entered.resolve(undefined);
                            return reply.promise;
                        }

                        return undefined;
                    }
                }
            );
            context.after(async () => client.destroy());
            await client.setSettings({
                syncIntervalMs: 100,
                networkRetryIntervalMs: 500
            });
            await client.start();
            const scan = context.mock.method(disk, "listFilesRecursively");

            emitServerMessage({ type: "vaultChanged", headEventId: 2 });
            await entered.promise;
            emitServerMessage({ type: "vaultChanged", headEventId: 3 });
            client.syncLocallyUpdatedFiles(["note.md"]);
            context.mock.timers.tick(100);
            reply.resolve(new Response(null, { status }));

            await assert.rejects(client.waitUntilFinished(), SyncError);
            context.mock.timers.tick(499);

            assert.equal(snapshots, 2);
            assert.equal(client.syncAttemptStatus, SyncAttemptStatus.FAILED);

            context.mock.timers.tick(1);
            if (status === 503) {
                await client.waitUntilFinished();

                assert.equal(snapshots, 3);
                assert.equal(scan.mock.callCount(), 1);
                assert.equal(client.syncAttemptStatus, SyncAttemptStatus.IDLE);
            } else {
                assert.equal(snapshots, 2);
                assert.equal(scan.mock.callCount(), 0);
                assert.equal(
                    client.syncAttemptStatus,
                    SyncAttemptStatus.FAILED
                );
            }
        });
    }

    it("falls back to a full listing for watcher events without a valid file path", async (context) => {
        const { client, disk } = await fixture({ "a.md": "old" });
        context.after(async () => client.destroy());
        await client.start();
        const scan = context.mock.method(disk, "listFilesRecursively");

        await disk.userWrite("new.md", bytes("discovered"));
        client.syncLocallyUpdatedFiles(["a.md", "", "invalid\\name"]);
        await client.waitUntilFinished();

        assert.equal(scan.mock.callCount(), 1);
        assert.equal(
            client.getDocumentSyncingStatus("new.md"),
            DocumentSyncStatus.UP_TO_DATE
        );
    });

    it("only examines the notified note and catches missed edits on hourly verification", async (context) => {
        context.mock.timers.enable({ apis: ["setInterval"] });
        const writes: string[] = [];
        const { client, disk } = await fixture(
            { "a.md": "old", "b.md": "other" },
            {
                observePut: (_, request) => {
                    if (request.path !== null) {
                        writes.push(request.path);
                    }
                }
            }
        );
        context.after(async () => client.destroy());
        await client.start();
        writes.length = 0;
        const scan = context.mock.method(disk, "listFilesRecursively");
        const stat = context.mock.method(disk, "stat");

        await disk.userWrite("a.md", bytes("new"));
        await disk.userWrite("b.md", bytes("missed"));
        client.syncLocallyUpdatedFiles(["a.md"]);
        await client.waitUntilFinished();

        assert.equal(scan.mock.callCount(), 0);
        assert.deepEqual(
            stat.mock.calls.map((call) => call.arguments[0]),
            ["a.md"]
        );
        assert.deepEqual(writes, ["a.md"]);

        context.mock.timers.tick(60 * 60_000);
        await client.waitUntilFinished();

        assert.equal(scan.mock.callCount(), 1);
        assert.deepEqual(writes, ["a.md", "b.md"]);

        await client.setSettings({ isSyncEnabled: false });
        context.mock.timers.tick(60 * 60_000);

        assert.equal(scan.mock.callCount(), 1);
    });

    it("falls back to identity matching for a missing path and keeps the rename", async (context) => {
        const { client, disk, persistence } = await fixture({
            "old.md": { id: "same", text: "note" }
        });
        context.after(async () => client.destroy());
        await client.start();
        const scan = context.mock.method(disk, "listFilesRecursively");

        await disk.userRename("old.md", "new.md");
        client.syncLocallyUpdatedFiles(["old.md"]);
        await client.waitUntilFinished();

        assert.equal(scan.mock.callCount(), 1);
        assert.equal(
            persistence.snapshot().sync?.remoteDocs[testId("same")]?.path,
            "new.md"
        );
    });

    it("syncs the visible side of a rename across the internal directory boundary", async (context) => {
        const { client, disk, persistence } = await fixture({});
        context.after(async () => client.destroy());
        const hidden = ".vault-link-sync/note.md";
        const visible = "note.md";
        await disk.userWrite(hidden, bytes("note"));
        await client.start();
        const list = context.mock.method(disk, "listFilesRecursively");

        await disk.userRename(hidden, visible);
        client.syncLocallyUpdatedFiles([hidden, visible]);
        await client.waitUntilFinished();

        assert.equal(
            client.getDocumentSyncingStatus(visible),
            DocumentSyncStatus.UP_TO_DATE
        );
        assert.equal(list.mock.callCount(), 1);

        await disk.userRename(visible, hidden);
        client.syncLocallyUpdatedFiles([visible, hidden]);
        await client.waitUntilFinished();

        assert.deepEqual(persistence.snapshot().sync?.remoteDocs, {});
        assert.equal(list.mock.callCount(), 2);

        client.syncLocallyUpdatedFiles([hidden, ".VAULT-LINK-SYNC/other.md"]);
        await client.waitUntilFinished();

        assert.equal(list.mock.callCount(), 2);
    });

    it("lets a status listener wait for requests coalesced during a pass", async (context) => {
        let snapshots = 0;

        const f = await fixture(
            {},
            {
                getVaultSnapshot: async () => {
                    snapshots++;

                    if (snapshots === 1) {
                        f.client.requestSync();
                        f.client.requestSync();
                    }

                    return undefined;
                }
            }
        );
        context.after(async () => f.client.destroy());

        const observed: Promise<number>[] = [];

        f.client.onSyncAttemptStatusChanged.add((status) => {
            if (status === SyncAttemptStatus.SYNCING) {
                observed.push(
                    f.client.waitUntilFinished().then(() => snapshots)
                );
            }
        });

        await f.client.start();

        assert.equal(observed.length, 1);
        assert.equal(await observed[0], 2);
    });

    it("starts disabled and picks up local changes when enabled", async (context) => {
        const { client, disk } = await fixture({});
        context.after(async () => client.destroy());

        await client.setSettings({ isSyncEnabled: false });
        await client.start();

        await assert.rejects(client.start(), /already been started/u);

        await disk.userWrite("a.md", bytes("new"));
        client.syncLocallyUpdatedFiles(["a.md"]);
        await client.waitUntilFinished();

        assert.equal(client.documentCount, 0);
        assert.equal(
            client.getDocumentSyncingStatus("a.md"),
            DocumentSyncStatus.SYNCING_IS_DISABLED
        );

        await client.setSettings({ isSyncEnabled: true });

        assert.equal(
            client.getDocumentSyncingStatus("a.md"),
            DocumentSyncStatus.UP_TO_DATE
        );
    });

    it("ignores WebSocket vaultChanged echoes already at or behind headEventId", async (context) => {
        let snapshotCalls = 0;
        let listCalls = 0;

        const f = await fixture(
            { "a.md": "hello" },
            {
                getVaultSnapshot: async () => {
                    snapshotCalls++;
                    return undefined;
                }
            }
        );
        context.after(async () => f.client.destroy());

        await f.client.start();
        assert.equal(f.persistence.snapshot().sync?.headEventId, 1);

        f.disk.boundary = (label): void => {
            if (label.startsWith("read:list:")) {
                listCalls++;
            }
        };

        const snapshotsBefore = snapshotCalls;
        f.emitServerMessage({ type: "vaultChanged", headEventId: 1 });

        await f.client.waitUntilFinished();

        assert.equal(snapshotCalls, snapshotsBefore);
        assert.equal(listCalls, 0);
    });

    it("reports a matching document as syncing until its upload receipt clears", async (context) => {
        const { client } = await fixture(
            { "a.md": { id: "a", text: "hello" } },
            {},
            (state) => {
                state.headEventId = parseVaultUpdateId(2);
                state.stateTag = parseStateTag("2:h");
                setSyncBase(state, vaultDoc("a", "a.md", 2, "hello"));
                state.inFlight = {
                    [testId("a")]: {
                        kind: "upload",
                        baseStateTag: parseStateTag("2:h"),
                        requestId: parseRequestId(crypto.randomUUID()),
                        parentVersionId: parseVaultUpdateId(2),
                        path: parseRelativePath("a.md")
                    }
                };
            }
        );
        context.after(async () => client.destroy());

        const statuses: DocumentSyncStatus[] = [];
        client.onSyncStateChanged.add(() => {
            statuses.push(client.getDocumentSyncingStatus("a.md"));
        });

        await client.start();

        assert.equal(statuses[0], DocumentSyncStatus.SYNCING);
        assert.equal(statuses.at(-1), DocumentSyncStatus.UP_TO_DATE);
    });
});
