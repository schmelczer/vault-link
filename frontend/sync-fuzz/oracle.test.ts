import type { AcceptedWrite } from "./types.ts";
import type { VaultDocument } from "../../frontend/sync-client/src/services/types/VaultDocument.ts";
import type { VaultSnapshot } from "../../frontend/sync-client/src/services/types/VaultSnapshot.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { StoredClient } from "sync-client";
import { Expectations } from "./expectations.ts";
import { test } from "node:test";
import {
    applyDiff,
    checkRecoveryMetadata,
    checkIdentities,
    recordPutReply,
    Tree,
    bytes,
    safePath,
    inspect,
    replaceOnce
} from "./oracle.ts";
import { validate } from "./scenario.ts";
import { generate } from "./generate.ts";

test("converging on missing, duplicated, or misplaced bytes fails the independent tree oracle", () => {
    const expected = new Tree();
    expected.write("d/a", bytes("A"));
    expected.write("d/b", bytes("B"));
    for (const [path, value] of [
        ["d/a", ""],
        ["d/c", "B"],
        ["d/b", "A"]
    ]) {
        const actual = new Tree();
        for (const [p, v] of expected.files) {
            actual.write(p, v);
        }
        actual.write(path, bytes(value));
        assert.throws(() => expected.compare(actual, "replica"), /replica:/);
    }
    assert.throws(() => expected.compare(new Tree(), "empty"), /directories/);
    assert.equal(replaceOnce(bytes("a#b"), "#", "$&").toString(), "a$&b");
    assert.throws(() => replaceOnce(bytes("xaa"), "a", "x"));
});
test("wire diffs count Unicode scalars, omit the suffix and reject nonexistent parents' ranges", () => {
    assert.equal(
        applyDiff(bytes("🌍一😀A"), [1, -1, "⛄", 1]).toString(),
        "🌍⛄😀"
    );
    assert.throws(() => applyDiff(bytes("😀"), [2]));
});
test("malformed programs fail before acquiring a sandbox", () => {
    for (const path of ["../oops", "/absolute", "a//b", "a\\b"]) {
        assert.throws(() => safePath(path));
    }
    for (const step of [
        ["write", "../escape", "a", "x"],
        ["arm", "A", "k", "before fs read", "duplicate"],
        ["server", "reboot"],
        ["bogus"],
        ["kill", "A", "extra"],
        ["write", "A", "a", { base64: "oops*" }],
        [
            "parallel",
            [
                ["reset", "A"],
                ["notify", "A", "p"]
            ]
        ]
    ]) {
        assert.throws(() =>
            validate({ version: 1, steps: [step, ["settle"]] })
        );
    }
    assert.throws(() => validate({ version: 1, steps: [["settle", ["A"]]] }));
    for (let i = 0; i < 256; i++) {
        validate(generate(i, 8));
    }
    assert.deepEqual(generate(21), generate(21));
});
const first: VaultDocument = {
    documentId: "d",
    path: "a.md",
    version: 1,
    contentVersion: 1,
    contentSize: 1,
    userId: "test",
    deviceId: "A",
    updatedDate: "2026-01-01T00:00:00Z"
};
const renamed = { ...first, path: "b.md", version: 2 };
const edited = { ...renamed, version: 3, contentVersion: 3, contentSize: 2 };
const mutations: AcceptedWrite[] = [
    {
        documentId: "d",
        request: {
            baseStateTag: "0:empty",
            requestId: "create",
            path: first.path,
            parentVersionId: null,
            content: { type: "Snapshot", value: "YQ==" }
        },
        ack: { type: "Accepted", document: first, stateTag: "one" }
    },
    {
        documentId: "d",
        request: {
            baseStateTag: "one",
            requestId: "rename",
            path: renamed.path,
            parentVersionId: 1
        },
        ack: { type: "Accepted", document: renamed, stateTag: "two" }
    },
    {
        documentId: "d",
        request: {
            baseStateTag: "two",
            requestId: "edit",
            path: edited.path,
            parentVersionId: 2,
            content: { type: "Diff", value: [1, "b"] }
        },
        ack: { type: "Accepted", document: edited, stateTag: "three" }
    },
    {
        documentId: "d",
        request: {
            baseStateTag: "three",
            requestId: "delete",
            path: null,
            parentVersionId: 3
        },
        ack: {
            type: "Deleted",
            documentId: "d",
            vaultUpdateId: 4,
            stateTag: "four"
        }
    }
];
function receipts(writes: AcceptedWrite[]) {
    return { acks: new Map(writes.map((w) => [w.request.requestId, w])) };
}
function makeServer(snapshot: VaultSnapshot, firstBytes = "a") {
    return {
        async get(path: string) {
            switch (path) {
                case "/vault-snapshot":
                    return Response.json(snapshot);
                case `/documents/d/versions/1/content?baseStateTag=${snapshot.stateTag}`:
                    return new Response(firstBytes);
                case `/documents/d/versions/3/content?baseStateTag=${snapshot.stateTag}`:
                    return new Response("ab");
                case "/documents/d/history?before=3&page_size=1":
                    return Response.json([
                        { documentId: "d", vaultUpdateId: 1 }
                    ]);
                default:
                    throw Error("unexpected API call " + path);
            }
        }
    };
}
test("a diff after a rename uses immutable content, including when the rename reply was lost", async () => {
    const snapshot = { headEventId: 3, stateTag: "three", documents: [edited] };
    for (const writes of [
        mutations.slice(0, 3),
        [mutations[0], mutations[2]]
    ]) {
        const { tree } = await inspect(makeServer(snapshot), receipts(writes));
        assert.deepEqual([...tree.files], [["b.md", bytes("ab")]]);
    }
});
test("deletes remove live membership and retain acknowledged content", async () => {
    const snapshot = { headEventId: 4, stateTag: "four", documents: [] };
    const ledger = receipts(mutations);
    assert.equal(
        (await inspect(makeServer(snapshot), ledger)).tree.files.size,
        0
    );
    await assert.rejects(
        inspect(makeServer({ ...snapshot, documents: [edited] }), ledger),
        /deletion still live/
    );
    await assert.rejects(
        inspect(makeServer(snapshot, "z"), ledger),
        /immutable acknowledged bytes/
    );
});
test("rejects a lost ACK, reused version, wrong parent, or replaced snapshot", async () => {
    const snapshot = { headEventId: 0, stateTag: "empty", documents: [] };
    await assert.rejects(
        inspect(makeServer(snapshot), receipts([mutations[0]])),
        /acknowledged request missing/
    );
    await assert.rejects(
        inspect(makeServer(snapshot), {
            ...receipts([]),
            snapshot: { ...snapshot, headEventId: 1 }
        }),
        /head rolled back/
    );
    await assert.rejects(
        inspect(makeServer(snapshot), {
            ...receipts([]),
            snapshot: { ...snapshot, stateTag: "replaced" }
        }),
        /observed snapshot changed/
    );
    const server = makeServer({
        headEventId: 2,
        stateTag: "two",
        documents: [renamed]
    });
    const duplicate = {
        ...mutations[0],
        request: { ...mutations[0].request, requestId: "duplicate" }
    };
    await assert.rejects(
        inspect(server, receipts([mutations[0], duplicate])),
        /duplicate or invalid acknowledged version/
    );
    const wrongParent = {
        ...mutations[1],
        request: { ...mutations[1].request, parentVersionId: null }
    };
    await assert.rejects(
        inspect(server, receipts([mutations[0], wrongParent])),
        /wrong parent/
    );
});

test("the memory gate rejects a brief excess, missing telemetry, swap, or OOM even after restart", async () => {
    const { verifyMemory } = await import("./server.ts");
    const counters = {
        "memory.peak": "15000000",
        "memory.max": "29999104",
        "memory.swap.max": "0",
        oom: "0",
        oom_kill: "0"
    };
    assert.equal(verifyMemory(counters, 32_000_000), 15_000_000);
    for (const change of [
        { "memory.peak": "32000000" },
        { "memory.peak": undefined },
        { "memory.max": "max" },
        { "memory.swap.max": "1" },
        { oom: "1" },
        { oom_kill: "1" }
    ]) {
        assert.throws(() =>
            verifyMemory({ ...counters, ...change }, 32_000_000)
        );
    }
});

test("every observed commit has a portable, exclusive file namespace", async () => {
    for (const collidingPath of ["a.md", "A.md", "a.md/child"]) {
        const occupied = {
            ...first,
            documentId: "second",
            path: collidingPath,
            version: 2,
            contentVersion: 2
        };
        const moved = { ...occupied, path: "free.md", version: 3 };
        const create: AcceptedWrite = {
            documentId: "second",
            request: {
                ...mutations[0].request,
                requestId: "second",
                path: collidingPath
            },
            ack: { type: "Accepted", document: occupied, stateTag: "two" }
        };
        const move: AcceptedWrite = {
            documentId: "second",
            request: {
                ...mutations[1].request,
                requestId: "move",
                path: "free.md",
                parentVersionId: 2
            },
            ack: { type: "Accepted", document: moved, stateTag: "three" }
        };
        const server = {
            get: async (path: string) =>
                path === "/vault-snapshot"
                    ? Response.json({
                          headEventId: 3,
                          stateTag: "three",
                          documents: [first, moved]
                      })
                    : new Response("a")
        };
        await assert.rejects(
            inspect(server, receipts([mutations[0], create, move])),
            /conflicting live path/
        );
        // The final snapshot proves the original owner remained there from v1.
        await assert.rejects(
            inspect(server, receipts([create, move])),
            /conflicting live path/
        );
    }
});

test("the receipt ledger catches rejected real retries across workers and distinguishes a superseded rename", async () => {
    const ledger = receipts([mutations[0], mutations[1]]);
    for (const rejected of [
        { status: 503 },
        { status: 200, conflictHead: 2 }
    ]) {
        assert.throws(
            () =>
                recordPutReply(ledger, {
                    documentId: "d",
                    request: mutations[0].request,
                    ...rejected
                }),
            /lost its acknowledgement/
        );
    }
    recordPutReply(ledger, structuredClone(mutations[0]));
    recordPutReply(ledger, {
        documentId: "d",
        request: mutations[1].request,
        status: 200,
        conflictHead: 3
    });
    await assert.rejects(
        inspect(
            makeServer({
                headEventId: 3,
                stateTag: "three",
                documents: [renamed]
            }),
            ledger
        ),
        /unsuperseded rename/
    );
    recordPutReply(ledger, mutations[2]);
    await inspect(
        makeServer({ headEventId: 3, stateTag: "three", documents: [edited] }),
        ledger
    );
});

test("settled recovery metadata is anchored to each live identity, path, version and bytes", () => {
    const tree = new Tree();
    tree.write(first.path, bytes("a"));
    const remote = {
        path: first.path,
        version: 2,
        contentVersion: 1,
        contentSize: 1
    };
    const hash = createHash("sha256").update("a").digest("hex");
    const doc = {
        path: first.path,
        basePath: first.path,
        baseVersion: 2,
        baseContent: { version: 1, hash },
        observedHash: hash
    };
    const sync = { vaultKey: "v", remoteDocs: { d: remote }, docs: { d: doc } };
    const check = (state: NonNullable<StoredClient["sync"]>) =>
        checkRecoveryMetadata(state, tree, tree, () => false, "A");
    check(sync);
    for (const field of [
        { path: "b" },
        { basePath: "b" },
        { baseVersion: 1 },
        { baseContent: { version: 2, hash } },
        { baseContent: { version: 1, hash: "wrong" } },
        { observedHash: "bad" },
        { pendingMerge: { base: { version: 1, hash }, resultHash: hash } }
    ]) {
        assert.throws(
            () => check({ ...sync, docs: { d: { ...doc, ...field } } }),
            /recovery metadata/
        );
    }
    assert.throws(() => check({ ...sync, docs: {} }), /missing recovery/);
    assert.throws(
        () => check({ ...sync, docs: { d: doc, orphan: doc } }),
        /stale recovery/
    );
});

test("concurrent deadline edits require the exact merged note when both writers join", () => {
    const model = new Expectations();
    const path = "note.md";
    const base = bytes("Due Monday");
    model.replica("A").started = true;
    const b = model.replica("B");
    b.started = true;
    model.change("A", path, base);
    model.shared(["A", "B"], model.authored).confirm();

    b.online = false;
    const overwrite = { overwrite: true, seen: base };
    model.change("B", path, bytes("Due Friday"), overwrite);
    model.change("A", path, bytes("Due Tuesday"), overwrite);
    const actual = new Tree();
    actual.write(path, bytes("Due Tuesday"));
    const partial = model.shared(["A"], actual);
    partial.tree.compareFiles(actual, "A");
    partial.confirm();

    b.online = true;
    const check = () =>
        model.shared(["A", "B"], actual).tree.compareFiles(actual, "server");
    assert.throws(check);
    actual.write(path, bytes("Due Friday Tuesday"));
    check();
    actual.write(
        "note (conflict 12345678-0000-0000-0000-000000000001).md",
        bytes("Due Friday")
    );
    assert.throws(check, /inventory/);
});

test("conflict retention binds bytes to this document and permits either recovered sibling assignment", () => {
    const model = new Expectations();
    const a = model.replica("A"),
        b = model.replica("B");
    a.started = b.started = true;
    const source = "folder/note.bin",
        unrelated = "unrelated.bin";
    const sibling =
        "folder/note (conflict 12345678-0000-0000-0000-000000000001).bin";
    const preexisting = sibling.replace("000000000001", "000000000002");
    const left = bytes("A"),
        right = bytes("B");
    model.change("A", unrelated, right);
    model.change("A", preexisting, right);
    model.change("B", source, right);
    model.change("A", source, left, { overwrite: true, seen: bytes("base") });
    model.retain(right, source);
    const actual = new Tree();
    for (const p of [unrelated, preexisting]) {
        actual.write(p, right);
    }
    actual.write(source, left);
    const check = () =>
        model.shared(["A", "B"], actual).tree.compareFiles(actual, "server");
    assert.throws(check, /retained edit absent/);
    actual.write(sibling, right);
    check();
    actual.write(source, right);
    actual.write(sibling, left);
    check();
    actual.write("extra", right);
    assert.throws(check, /inventory/);
});

test("recovery may park the original identity at a fresh sibling exactly once", () => {
    const prior = new Map([[first.path, first.documentId]]);
    const parked = { ...first, path: "recovered.md" };
    const replacement = { ...first, documentId: "new" };
    const recovery = new Map([[first.path, new Set([parked.path])]]);
    assert.throws(
        () => checkIdentities(prior, [replacement], recovery),
        /identity changed/
    );
    checkIdentities(prior, [parked, replacement], recovery);
    assert.throws(
        () =>
            checkIdentities(
                prior,
                [first, { ...parked, documentId: "new" }],
                recovery
            ),
        /identity changed/
    );
});

test("partial settles preserve unpublished replacements and deletions until their owner rejoins", () => {
    const model = new Expectations();
    const a = model.replica("A"),
        b = model.replica("B");
    a.started = b.started = true;
    const before = bytes("first"),
        after = bytes("second");
    model.change("A", "change", before);
    model.change("A", "gone", before);
    model.shared(["A", "B"], model.authored).confirm();
    b.online = false;
    model.change("B", "change", after);
    model.change("B", "gone", undefined);
    const remote = new Tree();
    remote.write("change", before);
    remote.write("gone", before);
    const partial = model.shared(["A"], remote);
    partial.tree.compareFiles(remote, "A");
    partial.confirm();
    b.online = true;
    model.offer("B");
    model.shared(["A", "B"], remote).tree.compareFiles(model.authored, "B");
});

test("a stale delete must preserve unseen bytes even when a third replica is offline", () => {
    const model = new Expectations(),
        base = bytes("base"),
        edit = bytes("unseen");
    model.replica("Offline");
    model.change("A", "x.bin", base);
    model.change("B", "x.bin", edit, { overwrite: true, seen: base });
    model.change("A", "x.bin", undefined, { overwrite: true, seen: base });
    assert.throws(
        () => model.shared(["A", "B"], new Tree()),
        /retained edit absent/
    );
    const live = new Tree();
    live.write("x.bin", edit);
    model.shared(["A", "B"], live).tree.compareFiles(live, "server");
});
