import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentState } from "../../src/persistence/database";
import type { HashedSnapshot } from "../../src/snapshot";
import {
    completeContentDownload,
    decideContentDownload,
    selectMergeBase,
    type ContentDownloadFacts
} from "../../src/sync-operations/content-plan";

const incorporated: DocumentState = {
    base: { vaultUpdateId: 4, hash: "base" },
    observedHash: "local"
};
const facts: ContentDownloadFacts = {
    document: incorporated,
    currentPath: "note.md",
    published: true,
    excluded: false,
    ignored: false
};

for (const [name, input, expected] of [
    ["incorporated content", facts, "skip"],
    ["excluded content", { ...facts, excluded: true }, "skip"],
    ["ignored content", { ...facts, ignored: true }, "skip"],
    ["unpublished local content", { ...facts, published: false }, "skip"],
    ["unobserved remote content", { ...facts, document: {} }, "download"],
    [
        "remote content absent from disk",
        { ...facts, currentPath: undefined },
        "download"
    ],
    [
        "deferred remote content without membership",
        {
            ...facts,
            published: false,
            document: {
                ...incorporated,
                remote: { vaultUpdateId: 5, contentSize: 10 }
            }
        },
        "download"
    ]
] as const) {
    test(`download eligibility: ${name}`, () => {
        const before = structuredClone(input);
        assert.equal(decideContentDownload(input).type, expected);
        assert.deepEqual(input, before);
    });
}

test("missing local identity clears its observation while retaining deferred content", () => {
    const document = {
        ...incorporated,
        remote: { vaultUpdateId: 4, contentSize: 10 }
    };
    const decision = decideContentDownload({
        ...facts,
        document,
        currentPath: undefined
    });

    assert.equal(decision.type, "download");
    assert.equal(decision.document.observedHash, undefined);
    assert.deepEqual(decision.document.remote, document.remote);
    assert.equal(document.observedHash, "local");
});

test("observed content drops remote heads already incorporated into its base", () => {
    for (const vaultUpdateId of [3, 4]) {
        const document = {
            ...incorporated,
            remote: { vaultUpdateId, contentSize: 10 }
        };
        const decision = decideContentDownload({ ...facts, document });

        assert.equal(decision.type, "skip");
        assert.equal(decision.document.remote, undefined);
        assert.equal(document.remote.vaultUpdateId, vaultUpdateId);
    }
});

test("merge bases distinguish first contact, server versions, and detached history", () => {
    const local = snapshot("local");
    assert.deepEqual(selectMergeBase({}, local), { type: "none" });
    assert.deepEqual(selectMergeBase(incorporated, undefined), {
        type: "none"
    });
    assert.deepEqual(selectMergeBase(incorporated, local), {
        type: "version",
        vaultUpdateId: 4
    });
    assert.deepEqual(
        selectMergeBase(
            { base: { vaultUpdateId: null, hash: "local" } },
            local
        ),
        { type: "local", snapshot: local }
    );
    assert.deepEqual(
        selectMergeBase({ base: { vaultUpdateId: null, hash: "old" } }, local),
        { type: "retry" }
    );
});

test("incorporation retains the remote base independently of merged local edits", () => {
    const base = snapshot("base");
    const local = snapshot("local");
    const remote = snapshot("remote");
    const merged = snapshot("merged");
    const head = { vaultUpdateId: 5, contentSize: remote.content.length };
    const document = { ...incorporated, remote: head };
    const result = completeContentDownload(
        document,
        head,
        local,
        remote,
        merged,
        base
    );

    assert.deepEqual(result.document, {
        base: { vaultUpdateId: 5, hash: "remote" },
        observedHash: "merged"
    });
    assert.deepEqual(result.write, {
        expected: local,
        replacement: merged,
        reconciliation: { base, remote }
    });
    assert.deepEqual(document, { ...incorporated, remote: head });
});

test("unchanged local bytes incorporate a remote version without a filesystem write", () => {
    const local = snapshot("local");
    const remote = snapshot("remote");
    const head = { vaultUpdateId: 5, contentSize: remote.content.length };
    const result = completeContentDownload({}, head, local, remote, local);

    assert.equal(result.write, undefined);
    assert.deepEqual(result.document, {
        base: { vaultUpdateId: 5, hash: "remote" },
        observedHash: "local"
    });
});

function snapshot(value: string): HashedSnapshot {
    return { hash: value, content: new TextEncoder().encode(value) };
}
