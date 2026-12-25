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
            shared: {
                basePath: "shared.md",
                baseVersion: 1,
                path: "local-rename.md",
                observedHash: "h1",
                baseContent: { version: 1, hash: "h1" }
            },
            localOnly: {
                path: "clash.md",
                observedHash: "h2"
            }
        };

        const next = reconcileManifest(state, {
            remoteDocs: {
                shared: vaultDoc("shared", "shared.md", 1, "hello"),
                remoteNew: vaultDoc("remoteNew", "clash.md", 2, "hello")
            },
            headEventId: 2,
            stateTag: "2:h",
            excluded: new Set(),
            ignoredFiles: new Set()
        });

        assert.equal(next.shared, "local-rename.md");
        assert.equal(next.remoteNew, "clash.md");
        assert.equal(next.localOnly, "clash (conflict localOnly).md");
    });

    it("preserves excluded server entries via frozen basePath and baseVersion", async () => {
        const state = createEmptySyncState(getVaultKey(undefined));

        state.remoteDocs = {
            secret: vaultDoc("secret", "private/secret.md", 1, "hello"),
            note: vaultDoc("note", "note.md", 2, "world")
        };

        state.docs = {
            secret: {
                basePath: "private/secret.md",
                baseVersion: 1,
                path: "private/secret.md",
                observedHash: "h-secret",
                baseContent: { version: 1, hash: "h-secret" }
            },
            note: {
                basePath: "note.md",
                baseVersion: 2,
                path: "renamed.md",
                observedHash: "h-note",
                baseContent: { version: 2, hash: "h-note" }
            }
        };

        const isIgnored = (path: string): boolean =>
            path.startsWith("private/");

        const remoteDocs = {
            ...state.remoteDocs,
            secret: vaultDoc(
                "secret",
                "private/moved-remotely.md",
                3,
                "hello",
                1
            )
        };
        const ignoredFiles = new Set<string>();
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
            headEventId: 3,
            stateTag: "3:h"
        };

        const paths = reconcileManifest(state, manifest);
        recordManifest(journal, manifest, paths, new Map());

        assert.equal(paths.secret, "private/secret.md");
        assert.equal(journal.state.remoteDocs.secret?.version, 3);
        assert.equal(journal.state.docs.secret, store.state.docs.secret);
        assert.equal(journal.state.docs.secret?.basePath, "private/secret.md");
        assert.equal(journal.state.docs.secret.baseVersion, 1);
    });

    it("allows a rename out of an ignored folder only when the old name is free", () => {
        const state = createEmptySyncState("test");
        state.docs.a = { basePath: "private/a", path: "a", observedHash: "a" };
        state.docs.b = { basePath: "private/b", path: "b", observedHash: "b" };

        const { documents: excluded } = documentExclusions(
            state,
            {
                a: vaultDoc("a", "private/a", 1, "a"),
                b: vaultDoc("b", "private/b", 2, "b")
            },
            {
                isIgnored: (path) => path.startsWith("private/"),
                isOversized: () => false
            },
            new Set(["private/B"])
        );

        assert.deepEqual(excluded, new Set(["b"]));
    });

    it("freezes both sides of oversized path conflicts, including aliases and ancestors", () => {
        const state = createEmptySyncState("test");
        state.docs.local = { path: "large/x", observedHash: "local" };

        const remote = {
            small: vaultDoc("small", "N.bin", 1, "tiny"),
            large: vaultDoc("large", "large", 2, "oversized"),
            other: vaultDoc("other", "other.md", 3, "tiny")
        };
        const ignored = new Set(["n.bin"]);
        const { documents: excluded } = documentExclusions(
            state,
            remote,
            { isIgnored: () => false, isOversized: (size) => size > 5 },
            ignored
        );

        assert.deepEqual(excluded, new Set(["small", "large", "local"]));

        const next = reconcileManifest(state, {
            remoteDocs: remote,
            headEventId: 3,
            stateTag: "3:h",
            excluded,
            ignoredFiles: ignored
        });

        assert.equal(next.local, "large/x");
        assert.equal(next.small, undefined);
        assert.equal(next.large, undefined);
        assert.equal(next.other, "other.md");
    });

    it("reserves ignored paths and breaks local ties by ID regardless of scan order", () => {
        const state = createEmptySyncState("test");
        state.docs.z = { path: "Note.md", observedHash: "z" };
        state.docs.a = { path: "note.md", observedHash: "a" };
        state.docs.b = { path: "ignored.md", observedHash: "b" };

        const resolved = reconcileManifest(state, {
            remoteDocs: {},
            headEventId: 0,
            stateTag: "0:h",
            excluded: new Set(),
            ignoredFiles: new Set(["ignored.md"])
        });

        assert.equal(resolved.a, "note.md");
        assert.equal(resolved.z, "Note (conflict z).md");
        assert.equal(resolved.b, "ignored (conflict b).md");
    });
});
