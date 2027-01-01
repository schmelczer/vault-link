import {
    parseStateTag,
    parseVaultUpdateId,
    parseRelativePath
} from "../../src/domain";
import { testId, testHash } from "../values";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SyncJournal } from "../../src/persistence/journal";
import { ClientStore } from "../../src/persistence/store";
import { MemoryPersistence, vaultDoc } from "../test-helpers";
import { getVaultKey } from "../../src/persistence/settings";
import { createEmptySyncState } from "../../src/persistence/state";
import { planFiles } from "../../src/sync-operations/file-plan";
import {
    type Manifest,
    planScan,
    recordManifest
} from "../../src/sync-operations/manifest";

describe("manifest reconciliation", () => {
    it("merges independent local and remote changes and resolves path conflicts deterministically", async () => {
        const state = createEmptySyncState("test");

        state.docs = {
            [testId("shared")]: {
                basePath: parseRelativePath("shared.md"),
                baseVersion: parseVaultUpdateId(1),
                kind: "present",
                path: parseRelativePath("local-rename.md"),
                observedHash: testHash("h1"),
                baseContent: {
                    version: parseVaultUpdateId(1),
                    hash: testHash("h1")
                }
            },
            [testId("localOnly")]: {
                kind: "present",
                path: parseRelativePath("clash.md"),
                observedHash: testHash("h2")
            }
        };

        const { paths: next } = await planFiles(state, {
            remoteDocs: {
                [testId("shared")]: vaultDoc("shared", "shared.md", 1, "hello"),
                [testId("remoteNew")]: vaultDoc(
                    "remoteNew",
                    "clash.md",
                    2,
                    "hello"
                )
            },
            headEventId: parseVaultUpdateId(2),
            stateTag: parseStateTag("2:h"),
            blockedIds: new Set(),
            blockedPaths: new Set()
        });

        assert.equal(next[testId("shared")], "local-rename.md");
        assert.equal(next[testId("remoteNew")], "clash.md");
        assert.equal(
            next[testId("localOnly")],
            `clash (conflict ${testId("localOnly")}).md`
        );
    });

    it("preserves blocked server entries via frozen basePath and baseVersion", async () => {
        const state = createEmptySyncState(getVaultKey(undefined));

        state.remoteDocs = {
            [testId("secret")]: vaultDoc(
                "secret",
                "private/secret.md",
                1,
                "hello"
            ),
            [testId("note")]: vaultDoc("note", "note.md", 2, "world")
        };

        state.docs = {
            [testId("secret")]: {
                basePath: parseRelativePath("private/secret.md"),
                baseVersion: parseVaultUpdateId(1),
                kind: "present",
                path: parseRelativePath("private/secret.md"),
                observedHash: testHash("h-secret"),
                baseContent: {
                    version: parseVaultUpdateId(1),
                    hash: testHash("h-secret")
                }
            },
            [testId("note")]: {
                basePath: parseRelativePath("note.md"),
                baseVersion: parseVaultUpdateId(2),
                kind: "present",
                path: parseRelativePath("renamed.md"),
                observedHash: testHash("h-note"),
                baseContent: {
                    version: parseVaultUpdateId(2),
                    hash: testHash("h-note")
                }
            }
        };

        const remoteDocs = {
            ...state.remoteDocs,
            [testId("secret")]: vaultDoc(
                "secret",
                "private/moved-remotely.md",
                3,
                "hello",
                1
            )
        };
        const blockedPaths = new Set([parseRelativePath("private")]);
        const store = await ClientStore.load(
            new MemoryPersistence({ sync: state })
        );
        const journal = new SyncJournal(store);

        const { blockedIds } = planScan(state, remoteDocs, store, blockedPaths);

        const manifest = {
            remoteDocs,
            blockedIds,
            blockedPaths,
            headEventId: parseVaultUpdateId(3),
            stateTag: parseStateTag("3:h")
        };

        const { paths } = await planFiles(state, manifest);
        recordManifest(journal, manifest, paths, new Map());

        assert.equal(paths[testId("secret")], "private/secret.md");
        assert.equal(journal.state.remoteDocs[testId("secret")]?.version, 3);
        assert.equal(
            journal.state.docs[testId("secret")],
            store.state.docs[testId("secret")]
        );
        assert.equal(
            journal.state.docs[testId("secret")]?.basePath,
            "private/secret.md"
        );
        assert.equal(journal.state.docs[testId("secret")]?.baseVersion, 1);
    });

    it("blocks conflicting aliases and descendants of inaccessible paths", async () => {
        const state = createEmptySyncState("test");
        state.docs[testId("local")] = {
            kind: "present",
            path: parseRelativePath("large/x"),
            observedHash: testHash("local")
        };

        const remote = {
            [testId("small")]: vaultDoc("small", "N.bin", 1, "tiny"),
            [testId("large")]: vaultDoc("large", "large", 2, "remote"),
            [testId("other")]: vaultDoc("other", "other.md", 3, "tiny")
        };
        const blockedPaths = new Set([
            parseRelativePath("n.bin"),
            parseRelativePath("large")
        ]);
        const store = await ClientStore.load(new MemoryPersistence());

        const { blockedIds } = planScan(state, remote, store, blockedPaths);

        assert.deepEqual(
            blockedIds,
            new Set(["small", "large", "local"].map(testId))
        );

        const { paths: next } = await planFiles(state, {
            remoteDocs: remote,
            headEventId: parseVaultUpdateId(3),
            stateTag: parseStateTag("3:h"),
            blockedIds,
            blockedPaths
        });

        assert.equal(next[testId("local")], "large/x");
        assert.equal(next[testId("small")], undefined);
        assert.equal(next[testId("large")], undefined);
        assert.equal(next[testId("other")], "other.md");
    });

    it("keeps first-sync conflict names stable across scan orders and new IDs", async () => {
        const a = testId("a");
        const b = testId("b");
        const first = {
            kind: "present" as const,
            path: parseRelativePath("a*b.txt"),
            observedHash: testHash("first")
        };
        const second = {
            kind: "present" as const,
            path: parseRelativePath("a?b.txt"),
            observedHash: testHash("second")
        };
        const state = createEmptySyncState("test");
        const manifest: Manifest = {
            firstSync: true,
            remoteDocs: {},
            headEventId: parseVaultUpdateId(0),
            stateTag: parseStateTag("0:h"),
            blockedIds: new Set(),
            blockedPaths: new Set()
        };

        state.docs = { [a]: first, [b]: second };
        const { paths: forward } = await planFiles(state, manifest);
        state.docs = { [a]: second, [b]: first };
        const { paths: reverse } = await planFiles(state, manifest);

        assert.equal(forward[a], "a_b.txt");
        assert.match(
            forward[b] ?? "",
            /^a_b \(conflict [a-f0-9-]{36}\)\.txt$/u
        );
        assert.equal(reverse[b], forward[a]);
        assert.equal(reverse[a], forward[b]);
    });

    it("reserves blocked paths and breaks local ties by ID regardless of scan order", async () => {
        const state = createEmptySyncState("test");
        state.docs[testId("z")] = {
            kind: "present",
            path: parseRelativePath("Note.md"),
            observedHash: testHash("z")
        };
        state.docs[testId("a")] = {
            kind: "present",
            path: parseRelativePath("note.md"),
            observedHash: testHash("a")
        };
        state.docs[testId("b")] = {
            kind: "present",
            path: parseRelativePath("blocked.md"),
            observedHash: testHash("b")
        };

        const { paths: resolved } = await planFiles(state, {
            remoteDocs: {},
            headEventId: parseVaultUpdateId(0),
            stateTag: parseStateTag("0:h"),
            blockedIds: new Set(),
            blockedPaths: new Set([parseRelativePath("blocked.md")])
        });

        assert.equal(resolved[testId("a")], "note.md");
        assert.equal(
            resolved[testId("z")],
            `Note (conflict ${testId("z")}).md`
        );
        assert.equal(
            resolved[testId("b")],
            `blocked (conflict ${testId("b")}).md`
        );
    });
});
