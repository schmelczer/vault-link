import assert from "node:assert/strict";
import { test } from "node:test";
import {
    Database,
    createEmptyDatabase,
    type PendingRequest
} from "../../src/persistence/database";
import { Settings } from "../../src/persistence/settings";
import {
    LocalChangesDuringReconciliation,
    PermanentSyncError
} from "../../src/errors/errors";
import {
    PushContentType,
    SyncEventType,
    UpdateResponseType
} from "../../src/services/protocol-types";
import type { PushContent } from "../../src/services/types/PushContent";
import type { FileManifestUpdateResponse } from "../../src/services/types/FileManifestUpdateResponse";
import { Logger } from "../../src/tracing/logger";
import { toHashedSnapshot, type HashedSnapshot } from "../../src/snapshot";
import { LocalEventJournal } from "../../src/sync-operations/local-event-journal";
import { LocalEventType } from "../../src/sync-operations/local-events";
import { UploadQueue } from "../../src/sync-operations/upload-queue";

test("upload encoding leaves a host rename for the caller's persistence revision guard", async () => {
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
    const logger = new Logger();
    const queue = new UploadQueue(
        new Settings(logger, { syncIntervalMs: 0 }, async () => undefined),
        {
            pushFileManifest: async (): Promise<never> => {
                throw new Error("Preparation must not send a request");
            },
            putFileContent: async (): Promise<never> => {
                throw new Error("Preparation must not send a request");
            }
        },
        { readSnapshot: async (): Promise<HashedSnapshot> => snapshot },
        {
            createUploadPayload: async (): Promise<PushContent> => {
                await localEvents.record({
                    type: LocalEventType.Move,
                    oldPath: "a.md",
                    relativePath: "user.md",
                    changeId: "user-rename"
                });
                return { type: PushContentType.Snapshot, value: "bG9jYWw=" };
            }
        }
    );

    const { revision } = localEvents;
    const pending = await queue.prepareNextUpload(database.state, new Set());
    assert.equal(pending?.type, SyncEventType.Content);
    assert.throws(() => {
        localEvents.assertRevision(revision);
    }, LocalChangesDuringReconciliation);
    assert.equal(saves, 0);
    assert.equal(database.state.pending, undefined);
});

test("content requests capture current bytes and take priority over manifest changes", async () => {
    const state = createEmptyDatabase("test");
    state.parentFileManifest = {
        fileManifestId: 4,
        entries: { a: "old.md" }
    };
    state.actualFileManifest.a = "new.md";
    state.documents.a = {
        observedHash: "old-observation",
        base: { vaultUpdateId: 3, hash: "base-hash" }
    };
    const snapshot = await toHashedSnapshot({
        content: new TextEncoder().encode("current")
    });
    const before = structuredClone(state);
    const queue = new UploadQueue(
        { isIgnored: (): boolean => false, isOversized: (): boolean => false },
        {
            pushFileManifest: async (): Promise<never> => {
                throw new Error("Preparation must not send");
            },
            putFileContent: async (): Promise<never> => {
                throw new Error("Preparation must not send");
            }
        },
        { readSnapshot: async (): Promise<HashedSnapshot> => snapshot },
        {
            createUploadPayload: async (
                path,
                version,
                current
            ): Promise<PushContent> => {
                assert.equal(path, "new.md");
                assert.equal(version, 3);
                assert.equal(current.hash, snapshot.hash);
                return {
                    type: PushContentType.Snapshot,
                    value: "Y3VycmVudA=="
                };
            }
        }
    );

    const pending = await queue.prepareNextUpload(state, new Set());
    assert.equal(pending?.type, SyncEventType.Content);
    assert.equal(pending.documentId, "a");
    assert.equal(pending.hash, snapshot.hash);
    assert.equal(pending.request.parentVersionId, 3);
    assert.deepEqual(pending.request.content, {
        type: PushContentType.Snapshot,
        value: "Y3VycmVudA=="
    });
    assert.deepEqual(state, before);
});

test("manifest preparation excludes new membership until its content has a base", async () => {
    const state = createEmptyDatabase("test");
    state.parentFileManifest = {
        fileManifestId: 4,
        entries: { a: "old.md" }
    };
    state.actualFileManifest = { a: "new.md", unobserved: "unobserved.md" };
    state.documents.a = {
        observedHash: "unchanged",
        base: { vaultUpdateId: 3, hash: "unchanged" }
    };
    const before = structuredClone(state);
    const queue = new UploadQueue(
        { isIgnored: (): boolean => false, isOversized: (): boolean => false },
        {
            pushFileManifest: async (): Promise<never> => {
                throw new Error("Preparation must not send");
            },
            putFileContent: async (): Promise<never> => {
                throw new Error("Preparation must not send");
            }
        },
        {
            readSnapshot: async (): Promise<HashedSnapshot> => ({
                hash: "unchanged",
                content: new Uint8Array()
            })
        },
        {
            createUploadPayload: async (): Promise<never> => {
                throw new Error("Unchanged content must not be encoded");
            }
        }
    );

    const pending = await queue.prepareNextUpload(state, new Set());
    assert.equal(pending?.type, SyncEventType.FileManifest);
    assert.equal(pending.request.parentFileManifestId, 4);
    assert.deepEqual(pending.request.entries, { a: "new.md" });
    assert.deepEqual(state, before);
});

test("sending retries the exact supplied request without changing pending state", async () => {
    const pending = {
        type: SyncEventType.FileManifest,
        request: { requestId: "same-id", parentFileManifestId: 3, entries: {} }
    } as const;
    const sent: unknown[] = [];
    const queue = new UploadQueue(
        { isIgnored: (): boolean => false, isOversized: (): boolean => false },
        {
            pushFileManifest: async (
                request
            ): Promise<FileManifestUpdateResponse> => {
                sent.push(request);
                return { type: UpdateResponseType.Accepted, fileManifestId: 4 };
            },
            putFileContent: async (): Promise<never> => {
                throw new Error("Wrong endpoint");
            }
        },
        {
            readSnapshot: async (): Promise<never> => {
                throw new Error("Sending must not read disk");
            }
        },
        {
            createUploadPayload: async (): Promise<never> => {
                throw new Error("Sending must not re-encode content");
            }
        }
    );

    const first = await queue.send(pending);
    const second = await queue.send(pending);
    assert.equal(first.pending, pending);
    assert.equal(second.pending, pending);
    assert.equal(first.type, SyncEventType.FileManifest);
    assert.deepEqual(first.response, {
        type: UpdateResponseType.Accepted,
        fileManifestId: 4
    });
    assert.equal(sent[0], pending.request);
    assert.equal(sent[1], pending.request);
});

test("content sending pairs its original request with the returned document response", async () => {
    const pending: PendingRequest = {
        type: SyncEventType.Content,
        documentId: "a",
        hash: "sent-hash",
        request: {
            requestId: "content-request",
            parentVersionId: 2,
            content: { type: PushContentType.Snapshot, value: "c2VudA==" }
        }
    };
    const response = {
        type: UpdateResponseType.Accepted,
        documentId: "a",
        vaultUpdateId: 3,
        contentSize: 4,
        userId: "user",
        deviceId: "device",
        updatedDate: "2026-01-01T00:00:00Z"
    } as const;
    const queue = sendingQueue({
        putFileContent: async (id, request): Promise<typeof response> => {
            assert.equal(id, "a");
            assert.equal(request, pending.request);
            return response;
        },
        pushFileManifest: async (): Promise<never> => {
            throw new Error("Wrong endpoint");
        }
    });

    const reply = await queue.send(pending);
    assert.equal(reply.type, SyncEventType.Content);
    assert.equal(reply.pending, pending);
    assert.equal(reply.response, response);
});

test("new permanent errors propagate without marking or replacing the exact request", async () => {
    const pending: PendingRequest = {
        type: SyncEventType.FileManifest,
        request: { requestId: "request", parentFileManifestId: 2, entries: {} }
    };
    const before = structuredClone(pending);
    const failure = new PermanentSyncError("rejected");
    const queue = sendingQueue({
        pushFileManifest: async (): Promise<never> => {
            throw failure;
        },
        putFileContent: async (): Promise<never> => {
            throw new Error("Wrong endpoint");
        }
    });

    await assert.rejects(queue.send(pending), failure);
    assert.deepEqual(pending, before);
});

test("saved rejections prevent sending and an existing pending request prevents preparation", async () => {
    const state = createEmptyDatabase("test");
    state.pending = {
        type: SyncEventType.FileManifest,
        rejection: "saved rejection",
        request: { requestId: "request", parentFileManifestId: 2, entries: {} }
    };
    const before = structuredClone(state);
    const queue = sendingQueue({
        pushFileManifest: async (): Promise<never> => {
            throw new Error("A rejected request must not be sent");
        },
        putFileContent: async (): Promise<never> => {
            throw new Error("Wrong endpoint");
        }
    });

    await assert.rejects(queue.send(state.pending), /saved rejection/u);
    assert.equal(await queue.prepareNextUpload(state, new Set()), undefined);
    assert.deepEqual(state, before);
});

function sendingQueue(
    service: ConstructorParameters<typeof UploadQueue>[1]
): UploadQueue {
    return new UploadQueue(
        {
            isIgnored: (): boolean => false,
            isOversized: (): boolean => false
        },
        service,
        {
            readSnapshot: async (): Promise<never> => {
                throw new Error("Sending must not read disk");
            }
        },
        {
            createUploadPayload: async (): Promise<never> => {
                throw new Error("Sending must not encode content");
            }
        }
    );
}
