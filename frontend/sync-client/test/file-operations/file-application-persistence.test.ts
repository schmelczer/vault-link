import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryDisk } from "../../../test-support/storage";
import { FileApplication } from "../../src/file-operations/file-application";
import { LocalChangesDuringReconciliation } from "../../src/errors/errors";
import { ClientMetadataStore } from "../../src/persistence/client-metadata-store";
import { Database, createEmptyDatabase } from "../../src/persistence/database";
import type { StoredClient } from "../../src/persistence/metadata-persistence-provider";
import { toHashedSnapshot } from "../../src/snapshot";
import { LocalEventJournal } from "../../src/sync-operations/local-event-journal";
import { LocalEventType } from "../../src/sync-operations/local-events";
import type { ServerConfigResponse } from "../../src/services/types/ServerConfigResponse";

for (const initialized of [false, true]) {
    test(
        `identity attribution during a receipt save avoids the shared-store lock (${initialized ? "initialized" : "bootstrap"})`,
        { timeout: 2000 },
        async () => {
            const disk = new MemoryDisk();
            const local = await toHashedSnapshot({
                content: new TextEncoder().encode("local")
            });
            const remote = await toHashedSnapshot({
                content: new TextEncoder().encode("remote")
            });
            await disk.userWrite("a.md", local.content);
            const initial = createEmptyDatabase("test");
            if (initialized) {
                initial.lastSeenUpdateId = 1;
            }

            initial.actualFileManifest.a = "a.md";
            initial.documents.a = { observedHash: local.hash };
            let persisted: StoredClient = {
                database: structuredClone(initial)
            };
            let notified = false;
            let notification = Promise.resolve();
            const attributed = Promise.withResolvers<undefined>();
            const metadata = await ClientMetadataStore.load({
                load: async () => structuredClone(persisted),
                save: async (next): Promise<void> => {
                    if (!notified && next.database?.documents.a?.application) {
                        notified = true;
                        await disk.userRename("a.md", "user.md");
                        notification = journal.record({
                            type: LocalEventType.Move,
                            oldPath: "a.md",
                            relativePath: "user.md",
                            changeId: "during-receipt"
                        });
                        // Attribution must finish while this save still owns the store lock.
                        // The notification's own save can follow once this callback returns.
                        await attributed.promise;
                    }

                    persisted = structuredClone(next);
                }
            });
            const database = new Database(
                initial,
                "test",
                async (next) => metadata.save({ database: next }),
                async () => metadata.reloadDatabase()
            );
            const files = new FileApplication(disk, database, {
                getConfig: async (): Promise<ServerConfigResponse> => ({
                    serverVersion: "test",
                    isAuthenticated: true,
                    supportedApiVersion: 4,
                    mergeableFileExtensions: ["md"]
                })
            });
            const journal = new LocalEventJournal(
                async () => {
                    const snapshot = await files.readWorkingIdentityState();
                    attributed.resolve(undefined);
                    return snapshot;
                },
                () => undefined,
                {
                    entries: [],
                    save: async (events): Promise<void> =>
                        metadata.save({ localChanges: events })
                }
            );
            const next = database.cloneState();
            next.lastSeenUpdateId = 2;
            next.documents.a = {
                observedHash: remote.hash,
                base: { vaultUpdateId: 2, hash: remote.hash }
            };

            await assert.rejects(
                files.executeFilePlan(
                    next,
                    {
                        a: { expected: local, replacement: remote }
                    },
                    journal,
                    journal.revision
                ),
                LocalChangesDuringReconciliation
            );
            await notification;
            assert(notified);
            assert.deepEqual(
                disk.userFiles(),
                new Map([["user.md", local.content]])
            );
            assert.equal(
                persisted.database?.lastSeenUpdateId,
                initialized ? 1 : undefined
            );
            assert.deepEqual(
                persisted.localChanges?.[0]?.identities,
                initialized ? { a: "a.md" } : undefined
            );
            assert.equal(
                persisted.database?.documents.a?.application?.resultHash,
                remote.hash
            );
        }
    );
}

test("a notification queued at executor completion sees the completed physical identities", async () => {
    const disk = new MemoryDisk();
    const content = new TextEncoder().encode("local");
    await disk.userWrite("a.md", content);
    const initial = createEmptyDatabase("test");
    initial.lastSeenUpdateId = 0;
    initial.actualFileManifest.a = "a.md";
    initial.documents.a = { observedHash: "hash" };
    let persisted = structuredClone(initial);
    const database = new Database(
        initial,
        "test",
        async (next): Promise<void> => {
            persisted = structuredClone(next);
        },
        async () => structuredClone(persisted)
    );
    const files = new FileApplication(disk, database, {
        getConfig: async (): Promise<ServerConfigResponse> => ({
            serverVersion: "test",
            isAuthenticated: true,
            supportedApiVersion: 4,
            mergeableFileExtensions: ["md"]
        })
    });
    const journal = new LocalEventJournal(
        async () => files.readWorkingIdentityState(),
        () => undefined,
        { entries: [], save: async (): Promise<void> => undefined }
    );
    const readBatch = journal.readBatchAfter.bind(journal);
    let reads = 0;
    let notification = Promise.resolve();
    journal.readBatchAfter = async (state): ReturnType<typeof readBatch> => {
        const batch = await readBatch(state);
        if (++reads === 2) {
            // Deliver after the final batch is accepted, but before the caller
            // awaiting execution can replace its own working projection.
            queueMicrotask(() => {
                queueMicrotask(() => {
                    const image = disk.image();
                    image.visible = image.visible.map(([path, entry]) => [
                        path === "remote.md" ? "user.md" : path,
                        entry
                    ]);
                    image.durable = image.durable.map(([path, entry]) => [
                        path === "remote.md" ? "user.md" : path,
                        entry
                    ]);
                    disk.restore(image);
                    notification = journal.record({
                        type: LocalEventType.Move,
                        oldPath: "remote.md",
                        relativePath: "user.md",
                        changeId: "completion-rename"
                    });
                });
            });
        }

        return batch;
    };

    const next = database.cloneState();
    next.actualFileManifest.a = "remote.md";
    next.lastSeenUpdateId = 1;
    await files.executeFilePlan(next, {}, journal, journal.revision);
    await notification;
    assert.deepEqual(journal.entries[0]?.identities, { a: "remote.md" });
    assert.deepEqual(disk.userFiles(), new Map([["user.md", content]]));
    assert.equal(persisted.lastSeenUpdateId, 1);
});
