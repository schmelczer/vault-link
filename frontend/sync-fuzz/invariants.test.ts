import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Actor } from "./actor.ts";
import { CheckpointAudit } from "./checkpoint-audit.ts";
import { checkSettledCheckpoint, verifySavedCheckpoint } from "./checkpoint.ts";
import { checkCompatibility } from "./compatibility.ts";
import { checkDispute, contested, disputes } from "./contested.ts";
import { manifestDigest } from "./delivery.ts";
import { generate } from "./generate.ts";
import { bytes, digest } from "./oracle.ts";
import { Progress } from "./progress.ts";
import { checkReads, ObservedTags } from "./reads.ts";
import { validate } from "./validate.ts";
import type { Attempt, Delivery, Ledger } from "./types.ts";

const {
    DEFAULT_SETTINGS,
    NodeFileSystemOperations,
    SqlitePersistence,
    parseRelativePath,
    parseContentHash,
    parsePublicationId,
    parseRequestId,
    parseDocumentId,
    parseVaultUpdateId,
    parseStateTag
}: typeof import("../sync-client/replay") = createRequire(import.meta.url)(
    "../sync-client/dist/replay.cjs"
);
const firstRequest = parseRequestId("00000000-0000-0000-0000-000000000002");
const documentId = parseDocumentId("00000000-0000-0000-0000-000000000001");
const path = parseRelativePath("item.bin");
const hash = parseContentHash(digest(bytes("base")));
const base = parseStateTag("0:empty");
const tag = parseStateTag("1:one");
const creation = {
    actor: "A",
    documentId,
    request: {
        deviceId: "A",
        requestId: firstRequest,
        parentVersionId: null,
        baseStateTag: base,
        path,
        hash
    }
};

test("a late audit reply cannot replace the original failure during worker shutdown", async (t) => {
    const worker = new Actor(() => {});
    t.after(() => worker.kill());
    await worker.call("diagnose");

    const exited = worker.kill();
    const reply = worker.call("verified", 1);

    await assert.rejects(reply, /worker disconnected/);
    await exited;
});

test("only checkpoints delivered to the submitting device can justify a new parent", () => {
    const tags = new ObservedTags();
    tags.received("A", tag);
    tags.received("B", base);
    const request = {
        ...creation.request,
        baseStateTag: tag,
        parentVersionId: 1
    };

    tags.check("A", request);
    assert.throws(
        () => tags.check("B", request),
        /unobserved upload checkpoint/
    );
    assert.throws(
        () => tags.check("B", { ...request, baseStateTag: base }),
        /parent newer/
    );
});

test("a correct final rename cannot hide a corrupt snapshot, cache response or download", () => {
    const row = {
        documentId,
        vaultUpdateId: 1,
        stateTag: tag,
        contentHash: hash,
        contentSize: 4,
        updatedDate: "2026-01-01T00:00:00Z",
        userId: "test",
        deviceId: "A"
    };
    const first = { ...row, version: 1, contentVersion: 1, path };
    const moved = { ...first, version: 2, path: "new.bin" };
    const rename = {
        documentId,
        actor: "B",
        request: {
            deviceId: "B",
            requestId: "next",
            parentVersionId: 1,
            baseStateTag: tag,
            path: moved.path
        }
    };
    const events = new Map<number, Attempt>([
        [1, creation],
        [2, rename]
    ]);
    const read = {
        seenHead: 1,
        tag,
        reset: false,
        floor: 0,
        manifest: manifestDigest([first])
    };
    const final = {
        seenHead: 2,
        tag: "2:two",
        reset: false,
        floor: 1,
        manifest: manifestDigest([moved])
    };
    const cached = {
        seenHead: 1,
        tag,
        reset: false,
        floor: 1,
        base: tag,
        cached: tag
    };
    const download = { id: documentId, version: 1, hash };

    function verify(delivery: Delivery) {
        const ledger: Ledger = {
            acks: new Map(),
            snapshot: {
                headEventId: 2,
                stateTag: final.tag,
                documents: [moved]
            },
            reads: [read, delivery, final].map((event) => ({
                ...event,
                actor: "B"
            }))
        };

        checkReads(events, ledger, new Map([[1, row]]), new Map());
    }

    verify(cached);
    verify({ download });
    verify({ ...read, base: "1:discarded", reset: true });
    assert.throws(
        () => verify({ ...read, manifest: final.manifest }),
        /incorrect delivered snapshot/
    );
    assert.throws(() => verify({ ...read, tag: "1:other" }), /different tags/);
    assert.throws(() => verify({ ...read, floor: 2 }), /unreachable snapshot/);
    assert.throws(
        () => verify({ ...read, reset: true }),
        /incorrect history reset/
    );
    assert.throws(() => verify({ ...cached, base }), /304 without matching/);
    assert.throws(
        () => verify({ download: { ...download, id: "other" } }),
        /incorrect delivered content/
    );
    assert.throws(
        () => verify({ download: { ...download, hash: "partial" } }),
        /incorrect delivered content/
    );
});

test("settled metadata must match native file identity and a dispatched request", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "settled-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, path), "base");

    const ledger: Ledger = { acks: new Map() };
    const receipt = {
        kind: "upload",
        requestId: firstRequest,
        parentVersion: null,
        baseStateTag: base,
        path,
        hash
    } as const;
    const doc = { path, observedHash: hash };
    const check = (fields: {
        fingerprint?: string;
        publicationId?: ReturnType<typeof parsePublicationId>;
        unconfirmed?: (typeof receipt)[];
    }) =>
        checkSettledCheckpoint(
            {
                vaultKey: "v",
                docs: { [documentId]: { ...doc, ...fields } },
                remoteDocs: {}
            },
            ledger,
            "A",
            root
        );

    await check({});
    await assert.rejects(check({ fingerprint: "old" }), /stale fingerprint/);
    await assert.rejects(
        check({ publicationId: parsePublicationId("old") }),
        /stale native identity/
    );
    await assert.rejects(
        check({ unconfirmed: [receipt] }),
        /unexplained unconfirmed/
    );

    ledger.attempts = new Map([[firstRequest, [creation]]]);
    await check({ unconfirmed: [receipt] });
    await assert.rejects(
        check({ unconfirmed: [receipt, receipt] }),
        /unexplained unconfirmed/
    );
});

test("a failed save may commit or roll back, but cannot mix the two checkpoints", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "checkpoint-failure-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = SqlitePersistence.open(join(root, "state.sqlite"), {
        settings: DEFAULT_SETTINGS,
        verifyRoot: new NodeFileSystemOperations(root).verifyRoot
    });
    t.after(() => store.close());

    const sync = { vaultKey: "v", stateTag: base, docs: {}, remoteDocs: {} };
    const old = { settings: {}, sync };
    const next = {
        settings: {},
        sync: {
            ...sync,
            stateTag: tag,
            docs: { [documentId]: { path, observedHash: hash } }
        }
    };

    await store.save(old);
    const previous = await verifySavedCheckpoint(root, old);

    await verifySavedCheckpoint(root, next, previous);
    await assert.rejects(
        verifySavedCheckpoint(root, next),
        /different checkpoint rows/
    );

    await store.save({ ...next, sync: { ...next.sync, stateTag: base } });
    await assert.rejects(
        verifySavedCheckpoint(root, next, previous),
        /different checkpoint rows/
    );

    await store.save(next);
    await verifySavedCheckpoint(root, next, previous);
});

test("SQLite preserves pending uploads across incompatible checkpoints and servers", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "compatibility-"));
    t.after(() => rm(root, { recursive: true, force: true }));

    const settings = {
        ...DEFAULT_SETTINGS,
        remoteUri: "http://test",
        vaultName: "test",
        isSyncEnabled: true
    };
    const version = parseVaultUpdateId(1);
    const sync = {
        vaultKey: JSON.stringify([settings.remoteUri, settings.vaultName]),
        stateTag: tag,
        headEventId: version,
        docs: {},
        remoteDocs: {
            [documentId]: {
                path,
                version,
                contentVersion: version,
                contentHash: hash,
                contentSize: 4,
                userId: "test"
            }
        },
        inFlight: {
            [documentId]: {
                kind: "upload" as const,
                requestId: firstRequest,
                path,
                parentVersion: version,
                baseStateTag: tag,
                hash
            }
        }
    };

    const state = SqlitePersistence.open(join(root, "state.sqlite"), {
        settings,
        verifyRoot: new NodeFileSystemOperations(root).verifyRoot
    });

    try {
        await state.save({ settings, sync });
    } finally {
        state.close();
    }

    await checkCompatibility(root, settings);
});

test("changing IDs and advancing unrelated files cannot mask a retry cycle", () => {
    const audit = new CheckpointAudit();
    const progress = new Progress();
    const save = (stateTag = base) =>
        audit.saved({
            sync: {
                vaultKey: "v",
                stateTag,
                docs: {},
                remoteDocs: {},
                inFlight: {
                    [documentId]: {
                        kind: "upload",
                        requestId: parseRequestId(crypto.randomUUID()),
                        parentVersion: null,
                        baseStateTag: base,
                        path,
                        hash
                    }
                }
            }
        });
    const conflict = (i: number) =>
        progress.conflict("A", documentId, {
            ...creation.request,
            hash: String(i)
        });

    for (let i = 0; i < 12; i++) {
        save();
        conflict(i);
        progress.accepted("other", i + 1);
    }

    assert.throws(() => save(), /repeated checkpoint/);
    assert.throws(() => conflict(12), /repeated conflict cycle/);

    save(tag);
    progress.accepted(documentId, 13);
    conflict(13);
});

test("an edit committed after a concurrent deletion must use a new identity", () => {
    const removal = {
        documentId,
        actor: "A",
        request: {
            deviceId: "A",
            requestId: "delete",
            baseStateTag: tag,
            parentVersionId: 1,
            path: null
        }
    };
    const edit = {
        documentId: "other",
        actor: "B",
        request: {
            ...creation.request,
            deviceId: "B",
            requestId: "edit",
            hash: digest(bytes("B"))
        }
    };
    const events = new Map<number, Attempt>([
        [1, creation],
        [2, removal],
        [3, edit]
    ]);

    checkDispute("delete-edit", events, "A");
    assert.throws(
        () => checkDispute("delete-edit", events, "B"),
        /unreachable/
    );

    edit.documentId = documentId;
    assert.throws(() => checkDispute("delete-edit", events), /unreachable/);
    events.set(2, {
        ...edit,
        request: { ...edit.request, parentVersionId: 1 }
    });
    events.delete(3);
    checkDispute("delete-edit", events, "B");
});

test("the contested matrix and repeated recovery profiles generate executable plans", () => {
    for (const kind of disputes) {
        for (const first of ["A", "B"] as const) {
            for (const crash of [false, true]) {
                validate(contested(kind, first, 42, crash));
            }
        }
    }

    for (const mode of [
        "standard",
        "strict",
        "native",
        "recovery",
        "combined"
    ] as const) {
        const trace = generate(42, 1, 3, 1, 1024, 1, mode);
        const native = mode === "native" || mode === "combined";

        validate(trace);
        assert.equal(
            !!trace.audit,
            ["strict", "recovery", "combined"].includes(mode)
        );
        assert.equal(
            trace.steps.some(([op]) => op === "watched"),
            native
        );

        if (native || mode === "recovery") {
            const edits = trace.steps.filter(
                (step) =>
                    step[0] === "atomic" && step[2] === "final-42/pending.md"
            );
            assert(edits.length >= 3);
            assert.notEqual(edits[0]![1], edits[1]![1]);
        }
    }
});
