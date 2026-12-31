import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordAttempt } from "./history.ts";
import { checkPresence, checkStatus, locateEdit } from "./observations.ts";
import { digest } from "./oracle.ts";
import type { Diagnostics, Ledger } from "./types.ts";

const {
    parseDeviceId,
    parseDocumentId,
    parseRelativePath,
    parseVaultUpdateId
}: typeof import("sync-client/host") = createRequire(import.meta.url)(
    "../sync-client/dist/replay.cjs"
);

test("a selection needs a matching identity, version and valid UTF-16 offsets", () => {
    const path = "cursor.md";
    const text = Buffer.from("A🌿B");
    const doc = {
        documentId: "11111111-2222-4333-8444-555555555555",
        path,
        version: 3,
        contentVersion: 2,
        contentSize: text.length,
        contentHash: digest(text),
        userId: "test",
        deviceId: "A",
        updatedDate: "2026-01-01T00:00:00Z"
    };
    const ledger: Ledger = {
        acks: new Map(),
        snapshot: { headEventId: 3, stateTag: "3:tag", documents: [doc] }
    };
    const item = {
        documentId: parseDocumentId(doc.documentId),
        vaultUpdateId: parseVaultUpdateId(doc.contentVersion),
        relativePath: parseRelativePath(path),
        cursors: [{ start: 1, end: 3 }],
        isOutdated: false
    };
    const view: Diagnostics = {
        counts: {},
        failures: [],
        cursors: [
            {
                userName: "test",
                deviceId: parseDeviceId("B"),
                documentsWithCursors: [item]
            }
        ]
    };
    const current = () => checkPresence(view, path, [1, 3], ledger, text);

    current();
    checkPresence(view, path, [1, 3], ledger, text, "B");

    assert.throws(
        () => checkPresence(view, path, [1, 3], ledger, text, "C"),
        /wrong cursor owner/
    );
    assert.throws(
        () => checkPresence(view, path, "absent", ledger, text),
        /unexpected cursor/
    );

    item.vaultUpdateId = parseVaultUpdateId(1);

    assert.throws(current, /stale cursor version/);
    assert.throws(
        () => checkPresence(view, path, "stale", ledger, text),
        /shown as current/
    );

    item.isOutdated = true;

    checkPresence(view, path, "stale", ledger, text);

    item.isOutdated = false;
    item.vaultUpdateId = parseVaultUpdateId(doc.contentVersion);
    item.cursors = [{ start: 1, end: 5 }];

    assert.throws(current, /outside text/);

    doc.documentId = "new occupant";

    assert.throws(current, /reused name/);
});

test("unresolved work must never be presented as complete", () => {
    checkStatus("SYNCING", "pending");
    checkStatus("AWAITING_CONFIRMATION", "pending");

    assert.throws(
        () => checkStatus("UP_TO_DATE", "pending"),
        /unresolved upload/
    );
    assert.throws(
        () => checkStatus("SYNCING", "BLOCKED"),
        /incorrect document status/
    );
});

test("only the displaced file and its recovery marker can explain a missing local save", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "vaultlink-preserve-"));
    t.after(async () => rm(root, { force: true, recursive: true }));

    const id = "12345678-0000-0000-0000-000000000001";
    const path = "x.bin";
    const value = Buffer.from("local edit");
    const held = join(root, ".vaultlink-hold-" + id + ".tmp");
    const marker = join(root, ".vaultlink-origin-" + id + ".tmp");
    const locate = () =>
        locateEdit(
            root,
            path,
            digest(value),
            async () => ({}),
            { acks: new Map() },
            { get: async () => assert.fail("unexpected server read") }
        );

    await writeFile(join(root, "other.bin"), value);

    await assert.rejects(locate(), /no recoverable copy/);

    await rename(join(root, "other.bin"), held);
    await writeFile(marker, JSON.stringify(["other.bin", digest(value), null]));

    await assert.rejects(locate(), /no recoverable copy/);

    await writeFile(marker, JSON.stringify([path, digest(value), null]));

    assert.equal(await locate(), "held");
});

test("a lost reply only protects an edit if its immutable bytes are still available", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "vaultlink-receipt-"));
    t.after(async () => rm(root, { force: true, recursive: true }));

    const ledger: Ledger = { acks: new Map() };
    const hash = digest(Buffer.from("unique"));
    recordAttempt(ledger, {
        documentId: "doc",
        request: {
            path: "a.bin",
            requestId: "put",
            deviceId: "A",
            baseStateTag: "1:old",
            parentVersionId: 1,
            hash
        }
    });
    let value = "unique";
    const server = {
        async get(path: string) {
            if (path === "/vault-snapshot") {
                return Response.json({ stateTag: "3:tip" });
            }

            if (
                path ===
                "/documents/doc/upload-status?requestId=put&baseStateTag=3%3Atip"
            ) {
                return Response.json({ version: 2, hasHistory: true });
            }

            assert.equal(
                path,
                "/documents/doc/versions/2/content?baseStateTag=3%3Atip"
            );
            return new Response(value);
        }
    };
    const locate = (since: number) =>
        locateEdit(
            root,
            "a.bin",
            hash,
            async () => ({}),
            ledger,
            server,
            since
        );

    assert.equal(await locate(1), "server");
    await assert.rejects(locate(2), /no recoverable copy/);

    value = "changed";

    await assert.rejects(locate(1), /incorrect protected server revision/);
});
