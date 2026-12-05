import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryDisk } from "../../../test-support/storage";
import { LocalChangesDuringReconciliation } from "../../src/errors/errors";
import { FileApplication } from "../../src/file-operations/file-application";
import { FileKind } from "../../src/file-operations/filesystem-operations";
import {
    Database,
    createEmptyDatabase,
    type DocumentState,
    type StoredDatabase
} from "../../src/persistence/database";
import type { DocumentVersionWithoutContent } from "../../src/services/types/DocumentVersionWithoutContent";
import type { ServerConfigResponse } from "../../src/services/types/ServerConfigResponse";
import { toHashedSnapshot, type HashedSnapshot } from "../../src/snapshot";
import {
    ContentSync,
    type ContentDownloadInput
} from "../../src/sync-operations/content-sync";
import { LocalEventJournal } from "../../src/sync-operations/local-event-journal";
import { FixedSizeDocumentCache } from "../../src/utils/data-structures/fix-sized-cache";

test("download materialization returns metadata and a merge without changing its input", async () => {
    const f = await fixture();
    const before = structuredClone(f.input);
    const result = await f.content.planDownload(f.input);

    assert.deepEqual(f.input, before);
    assert.deepEqual(f.fetches, [1, 2]);
    assert.equal(result.document.base?.vaultUpdateId, 2);
    assert.equal(result.document.base.hash, f.remote.hash);
    assert.equal(result.document.remote, undefined);
    assert.equal(
        new TextDecoder().decode(result.write?.replacement.content),
        "LOCAL\nBASE\nREMOTE\n"
    );
    assert.equal(result.write?.expected?.hash, f.local.hash);
    assert.equal(result.document.observedHash, result.write.replacement.hash);
    assert.equal(result.write.reconciliation?.base?.hash, f.base.hash);
    assert.equal(result.write.reconciliation.remote.hash, f.remote.hash);
});

test("excluded documents preserve deferred metadata without reading remote content", async () => {
    const f = await fixture();
    const result = await f.content.planDownload({ ...f.input, excluded: true });

    assert.deepEqual(f.fetches, []);
    assert.deepEqual(result.document, f.input.document);
    assert.equal(result.write, undefined);
});

test("an oversized remote head remains deferred without fetching its bytes", async () => {
    const f = await fixture({ sizeLimit: 3 });
    const result = await f.content.planDownload(f.input);

    assert.deepEqual(f.fetches, []);
    assert.deepEqual(result.document, f.input.document);
    assert.equal(result.write, undefined);
});

test("oversized local bytes defer an otherwise eligible remote download", async () => {
    const f = await fixture({
        localText: "LOCAL CONTENT TOO LARGE\n",
        sizeLimit: 15
    });
    const result = await f.content.planDownload(f.input);

    assert.deepEqual(f.fetches, []);
    assert.deepEqual(result.document, f.input.document);
    assert.equal(result.write, undefined);
});

test("a changed detached history base requests a fresh scan before fetching versions", async () => {
    const f = await fixture();
    await assert.rejects(
        f.content.planDownload({
            ...f.input,
            document: {
                ...f.input.document,
                base: { vaultUpdateId: null, hash: "old-history-hash" }
            }
        }),
        LocalChangesDuringReconciliation
    );
    assert.deepEqual(f.fetches, []);
});

test("a matching detached base uses current bytes without fetching abandoned history", async () => {
    const f = await fixture();
    const result = await f.content.planDownload({
        ...f.input,
        document: {
            ...f.input.document,
            base: { vaultUpdateId: null, hash: f.local.hash }
        }
    });

    assert.deepEqual(f.fetches, [2]);
    assert.equal(result.write?.replacement.hash, f.remote.hash);
    assert.equal(result.document.base?.vaultUpdateId, 2);
});

test("first contact fetches metadata and uses no shared merge ancestor", async () => {
    const f = await fixture({ localText: "LOCAL\n", remoteText: "REMOTE\n" });
    const result = await f.content.planDownload({
        ...f.input,
        document: { observedHash: f.local.hash }
    });

    assert.deepEqual(f.fetches, ["metadata", 2]);
    const merged = new TextDecoder().decode(result.write?.replacement.content);
    assert(merged.includes("LOCAL"));
    assert(merged.includes("REMOTE"));
});

test("first-contact application keeps a late edit on its original local line", async () => {
    const f = await fixture({ localText: "LOCAL\n", remoteText: "REMOTE\n" });
    const planned = await f.content.planDownload({
        ...f.input,
        document: { observedHash: f.local.hash }
    });
    assert(planned.write);
    assert.equal(planned.write.reconciliation?.base, undefined);
    assert.equal(planned.write.reconciliation?.remote.hash, f.remote.hash);

    const initial = createEmptyDatabase("test");
    initial.lastSeenUpdateId = 0;
    initial.actualFileManifest.document = "note.md";
    initial.documents.document = { observedHash: f.local.hash };
    let saved = structuredClone(initial);
    const database = new Database(
        initial,
        "test",
        async (state): Promise<void> => {
            saved = structuredClone(state);
        },
        async (): Promise<StoredDatabase> => structuredClone(saved)
    );
    const disk = new MemoryDisk();
    await disk.userWrite("note.md", f.local.content);
    const files = new FileApplication(disk, database, f.config);
    const localEvents = new LocalEventJournal(
        async (): Promise<StoredDatabase> => files.readWorkingIdentityState(),
        () => undefined,
        { entries: [], save: async (): Promise<void> => undefined }
    );
    const next = database.cloneState();
    next.parentFileManifest = {
        fileManifestId: 2,
        entries: { document: "note.md" }
    };
    next.documents.document = planned.document;
    next.lastSeenUpdateId = 2;
    await disk.userWrite(
        "note.md",
        new TextEncoder().encode("LOCAL CHANGED\n")
    );
    await files.executeFilePlan(
        next,
        { document: planned.write },
        localEvents,
        localEvents.revision
    );

    assert.deepEqual(
        disk.userFiles().get("note.md"),
        new TextEncoder().encode("LOCAL CHANGED\nREMOTE\n")
    );
    assert.equal(database.state.documents.document?.base?.hash, f.remote.hash);
});

test("concurrent unmergeable downloads retain remote bytes and its new base", async () => {
    const f = await fixture();
    const result = await f.content.planDownload({
        ...f.input,
        path: "note.bin"
    });

    assert.equal(result.write?.replacement.hash, f.remote.hash);
    assert.equal(result.document.observedHash, f.remote.hash);
    assert.equal(result.document.base?.hash, f.remote.hash);
});

interface FixtureOptions {
    localText?: string;
    remoteText?: string;
    sizeLimit?: number;
}

interface Fixture {
    content: ContentSync;
    input: ContentDownloadInput;
    fetches: (number | "metadata")[];
    local: HashedSnapshot;
    base: HashedSnapshot;
    remote: HashedSnapshot;
    config: { getConfig: () => Promise<ServerConfigResponse> };
}

async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
    const snapshot = async (text: string): Promise<HashedSnapshot> =>
        toHashedSnapshot({ content: new TextEncoder().encode(text) });
    const base = await snapshot("BASE\n");
    const local = await snapshot(options.localText ?? "LOCAL\nBASE\n");
    const remote = await snapshot(options.remoteText ?? "BASE\nREMOTE\n");
    const head = {
        vaultUpdateId: 2,
        contentSize: remote.content.length,
        documentId: "document",
        userId: "user",
        deviceId: "device",
        updatedDate: "2026-01-01T00:00:00Z"
    };
    const fetches: (number | "metadata")[] = [];
    const document: DocumentState = {
        base: { vaultUpdateId: 1, hash: base.hash },
        observedHash: local.hash,
        remote: { vaultUpdateId: 2, contentSize: remote.content.length }
    };
    const input: ContentDownloadInput = {
        documentId: "document",
        path: "note.md",
        currentPath: "note.md",
        document,
        published: true,
        excluded: false
    };
    const config = {
        getConfig: async (): Promise<ServerConfigResponse> => ({
            serverVersion: "test",
            supportedApiVersion: 4,
            isAuthenticated: true,
            mergeableFileExtensions: ["md"]
        })
    };
    const content = new ContentSync(
        { state: { actualFileManifest: { document: "note.md" } } },
        {
            isIgnored: (): boolean => false,
            isOversized: (size): boolean =>
                size > (options.sizeLimit ?? Infinity)
        },
        {
            getDocumentMetadata:
                async (): Promise<DocumentVersionWithoutContent> => {
                    fetches.push("metadata");
                    return head;
                },
            getDocumentVersionContent: async ({
                vaultUpdateId
            }): Promise<Uint8Array> => {
                fetches.push(vaultUpdateId);
                return vaultUpdateId === 1 ? base.content : remote.content;
            }
        },
        {
            fs: {
                stat: async (): Promise<{ kind: FileKind; size: number }> => ({
                    kind: FileKind.File,
                    size: local.content.length
                })
            },
            readSnapshot: async (): Promise<HashedSnapshot> => local
        },
        config,
        new FixedSizeDocumentCache(1024)
    );

    return { content, input, fetches, local, base, remote, config };
}
