import {
    parseStateTag,
    parseVaultUpdateId,
    parseRelativePath,
    type RelativePath
} from "../../src/domain";
import { testId, testHash } from "../values";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SyncJournal } from "../../src/persistence/journal";
import { ClientStore } from "../../src/persistence/store";
import { MemoryPersistence, vaultDoc } from "../test-helpers";
import { getVaultKey } from "../../src/persistence/settings";
import { createEmptySyncState } from "../../src/persistence/state";
import {
    documentExclusions,
    reconcileManifest,
    recordManifest
} from "../../src/sync-operations/manifest";

describe("manifest reconciliation", () => {
    it("merges independent local and remote changes and resolves path conflicts deterministically", () => {
        const state = createEmptySyncState("test");

        state.docs = {
            [testId("shared")]: {
                basePath: parseRelativePath("shared.md"),
                baseVersion: parseVaultUpdateId(1),
                path: parseRelativePath("local-rename.md"),
                observedHash: testHash("h1"),
                baseContent: {
                    version: parseVaultUpdateId(1),
                    hash: testHash("h1")
                }
            },
            [testId("localOnly")]: {
                path: parseRelativePath("clash.md"),
                observedHash: testHash("h2")
            }
        };

        const next = reconcileManifest(state, {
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
            excluded: new Set(),
            ignoredFiles: new Set()
        });

        assert.equal(next[testId("shared")], "local-rename.md");
        assert.equal(next[testId("remoteNew")], "clash.md");
        assert.equal(
            next[testId("localOnly")],
            `clash (conflict ${testId("localOnly")}).md`
        );
    });

    it("preserves excluded server entries via frozen basePath and baseVersion", async () => {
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
                path: parseRelativePath("renamed.md"),
                observedHash: testHash("h-note"),
                baseContent: {
                    version: parseVaultUpdateId(2),
                    hash: testHash("h-note")
                }
            }
        };

        const isIgnored = (path: string): boolean =>
            path.startsWith("private/");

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
        const ignoredFiles = new Set<RelativePath>();
        const { documents: excluded } = documentExclusions(
            state,
            remoteDocs,
            { isIgnored, isOversized: () => false },
            ignoredFiles
        );
        const store = await ClientStore.load(
            new MemoryPersistence({ sync: state })
        );
        const journal = new SyncJournal(store);

        const manifest = {
            remoteDocs,
            excluded,
            ignoredFiles,
            headEventId: parseVaultUpdateId(3),
            stateTag: parseStateTag("3:h")
        };

        const paths = reconcileManifest(state, manifest);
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

    it("allows a rename out of an ignored folder only when the old name is free", () => {
        const state = createEmptySyncState("test");
        state.docs[testId("a")] = {
            basePath: parseRelativePath("private/a"),
            path: parseRelativePath("a"),
            observedHash: testHash("a")
        };
        state.docs[testId("b")] = {
            basePath: parseRelativePath("private/b"),
            path: parseRelativePath("b"),
            observedHash: testHash("b")
        };

        const { documents: excluded } = documentExclusions(
            state,
            {
                [testId("a")]: vaultDoc("a", "private/a", 1, "a"),
                [testId("b")]: vaultDoc("b", "private/b", 2, "b")
            },
            {
                isIgnored: (path) => path.startsWith("private/"),
                isOversized: () => false
            },
            new Set([parseRelativePath("private/B")])
        );

        assert.deepEqual(excluded, new Set([testId("b")]));
    });

    it("freezes both sides of oversized path conflicts, including aliases and ancestors", () => {
        const state = createEmptySyncState("test");
        state.docs[testId("local")] = {
            path: parseRelativePath("large/x"),
            observedHash: testHash("local")
        };

        const remote = {
            [testId("small")]: vaultDoc("small", "N.bin", 1, "tiny"),
            [testId("large")]: vaultDoc("large", "large", 2, "oversized"),
            [testId("other")]: vaultDoc("other", "other.md", 3, "tiny")
        };
        const ignored = new Set([parseRelativePath("n.bin")]);
        const { documents: excluded } = documentExclusions(
            state,
            remote,
            { isIgnored: () => false, isOversized: (size) => size > 5 },
            ignored
        );

        assert.deepEqual(
            excluded,
            new Set(["small", "large", "local"].map(testId))
        );

        const next = reconcileManifest(state, {
            remoteDocs: remote,
            headEventId: parseVaultUpdateId(3),
            stateTag: parseStateTag("3:h"),
            excluded,
            ignoredFiles: ignored
        });

        assert.equal(next[testId("local")], "large/x");
        assert.equal(next[testId("small")], undefined);
        assert.equal(next[testId("large")], undefined);
        assert.equal(next[testId("other")], "other.md");
    });

    it("reserves ignored paths and breaks local ties by ID regardless of scan order", () => {
        const state = createEmptySyncState("test");
        state.docs[testId("z")] = {
            path: parseRelativePath("Note.md"),
            observedHash: testHash("z")
        };
        state.docs[testId("a")] = {
            path: parseRelativePath("note.md"),
            observedHash: testHash("a")
        };
        state.docs[testId("b")] = {
            path: parseRelativePath("ignored.md"),
            observedHash: testHash("b")
        };

        const resolved = reconcileManifest(state, {
            remoteDocs: {},
            headEventId: parseVaultUpdateId(0),
            stateTag: parseStateTag("0:h"),
            excluded: new Set(),
            ignoredFiles: new Set([parseRelativePath("ignored.md")])
        });

        assert.equal(resolved[testId("a")], "note.md");
        assert.equal(
            resolved[testId("z")],
            `Note (conflict ${testId("z")}).md`
        );
        assert.equal(
            resolved[testId("b")],
            `ignored (conflict ${testId("b")}).md`
        );
    });
});
