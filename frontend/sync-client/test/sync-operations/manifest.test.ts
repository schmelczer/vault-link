import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SyncJournal } from "../../src/persistence/journal";
import { ClientStore } from "../../src/persistence/store";
import { MemoryPersistence } from "../test-helpers";
import { getVaultKey } from "../../src/persistence/settings";
import { createEmptySyncState } from "../../src/persistence/state";
import {
    documentExclusions,
    reconcileManifest,
    resolvePaths,
    recordManifest
} from "../../src/sync-operations/manifest";

describe("manifest reconciliation", () => {
    it("merges independent local and remote changes and resolves path conflicts deterministically", () => {
        const state = createEmptySyncState("test");

        state.remoteDocs = {
            shared: {
                path: "shared.md",
                version: 1,
                contentVersion: 1,
                userId: "u",
                contentSize: 5
            }
        };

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

        const next = reconcileManifest(
            state,
            {
                shared: {
                    path: "shared.md",
                    version: 1,
                    contentVersion: 1,
                    userId: "u",
                    contentSize: 5
                },
                remoteNew: {
                    path: "clash.md",
                    version: 2,
                    contentVersion: 2,
                    userId: "u",
                    contentSize: 5
                }
            },
            new Set(),
            new Set()
        );

        assert.equal(next.shared, "local-rename.md");
        assert.equal(next.remoteNew, "clash.md");
        assert.equal(next.localOnly, "clash (conflict localOnly).md");
    });

    it("preserves excluded server entries via frozen basePath and baseVersion", async () => {
        const state = createEmptySyncState(getVaultKey(undefined));

        state.remoteDocs = {
            secret: {
                path: "private/secret.md",
                version: 1,
                contentVersion: 1,
                userId: "u",
                contentSize: 5
            },
            note: {
                path: "note.md",
                version: 2,
                contentVersion: 2,
                userId: "u",
                contentSize: 5
            }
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
            secret: {
                path: "private/moved-remotely.md",
                version: 3,
                contentVersion: 1,
                userId: "u",
                contentSize: 5
            }
        };
        const ignoredFiles = new Set<string>();
        const excluded = documentExclusions(
            state,
            remoteDocs,
            { isIgnored, isOversized: () => false },
            ignoredFiles
        );
        const store = await ClientStore.load(
            new MemoryPersistence({ sync: state })
        );
        const journal = new SyncJournal(store);

        const paths = reconcileManifest(
            state,
            remoteDocs,
            excluded,
            ignoredFiles
        );
        recordManifest(journal, {
            paths,
            remoteDocs,
            excluded,
            ignoredFiles,
            headEventId: 3,
            stateTag: "3:h"
        });

        assert.equal(paths.secret, "private/secret.md");
        assert.equal(journal.state.remoteDocs.secret?.version, 3);
        assert.equal(journal.state.docs.secret, store.state.docs.secret);
        assert.equal(journal.state.docs.secret?.basePath, "private/secret.md");
        assert.equal(journal.state.docs.secret.baseVersion, 1);
    });

    it("freezes both sides of oversized path conflicts, including aliases and ancestors", () => {
        const state = createEmptySyncState("test");
        state.docs.local = { path: "large/x", observedHash: "local" };

        const remote = {
            small: {
                path: "N.bin",
                version: 1,
                contentVersion: 1,
                userId: "u",
                contentSize: 4
            },
            large: {
                path: "large",
                version: 2,
                contentVersion: 2,
                userId: "u",
                contentSize: 9
            },
            other: {
                path: "other.md",
                version: 3,
                contentVersion: 3,
                userId: "u",
                contentSize: 4
            }
        };
        const ignored = new Set(["n.bin"]);
        const excluded = documentExclusions(
            state,
            remote,
            { isIgnored: () => false, isOversized: (size) => size > 5 },
            ignored
        );

        assert.deepEqual(excluded, new Set(["small", "large", "local"]));

        const next = reconcileManifest(state, remote, excluded, ignored);

        assert.equal(next.local, "large/x");
        assert.equal(next.small, undefined);
        assert.equal(next.large, undefined);
        assert.equal(next.other, "other.md");
    });

    it("keeps reserved paths occupied by ignored local files", () => {
        const resolved = resolvePaths(
            { a: "ignored.md" },
            {},
            [],
            ["ignored.md"]
        );

        assert.equal(resolved.a, "ignored (conflict a).md");
    });
});
