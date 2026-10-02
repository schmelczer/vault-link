/* eslint-disable @typescript-eslint/no-unsafe-type-assertion */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Database, createEmptyDatabase } from "../../src/persistence/database";
import { Settings } from "../../src/persistence/settings";
import { LocalChangesDuringReconciliation } from "../../src/errors/errors";
import type { FilePlanExecutor } from "../../src/file-operations/file-plan-executor";
import type { SyncService } from "../../src/services/sync-service";
import { PushContentType } from "../../src/services/protocol-types";
import { Logger } from "../../src/tracing/logger";
import { SyncHistory } from "../../src/tracing/sync-history";
import { toHashedSnapshot } from "../../src/snapshot";
import type { ContentSync } from "../../src/sync-operations/content-sync";
import { LocalEventJournal } from "../../src/sync-operations/local-event-journal";
import { LocalEventType } from "../../src/sync-operations/local-events";
import { UploadQueue } from "../../src/sync-operations/upload-queue";

test("a host rename during upload encoding prevents saving a stale request", async () => {
    const initial = createEmptyDatabase("test");
    initial.lastSeenUpdateId = 0;
    initial.actualFileManifest.a = "a.md";
    const snapshot = await toHashedSnapshot({
        content: new TextEncoder().encode("local")
    });
    initial.documents.a = { observedHash: snapshot.hash };
    let saves = 0;
    const database = new Database(
        initial,
        "test",
        async (): Promise<void> => {
            saves++;
        },
        async () => structuredClone(initial)
    );
    const localEvents = new LocalEventJournal(
        async () => database.cloneState(),
        () => undefined,
        { entries: [], save: async (): Promise<void> => undefined }
    );
    const files = {
        readSnapshot: async () => snapshot
    } as unknown as FilePlanExecutor;
    const content = {
        createUploadPayload: async () => {
            await localEvents.record({
                type: LocalEventType.Move,
                oldPath: "a.md",
                relativePath: "user.md",
                changeId: "user-rename"
            });
            return { type: PushContentType.Snapshot, value: "bG9jYWw=" };
        }
    } as unknown as ContentSync;
    const logger = new Logger();
    const queue = new UploadQueue(
        database,
        new Settings(logger, { syncIntervalMs: 0 }, async () => undefined),
        {} as SyncService,
        files,
        content,
        new SyncHistory(logger),
        async () => undefined,
        localEvents
    );

    await assert.rejects(
        queue.persistNextUpload(new Set(), localEvents.generation),
        LocalChangesDuringReconciliation
    );
    assert.equal(saves, 0);
    assert.equal(database.state.pending, undefined);
});
