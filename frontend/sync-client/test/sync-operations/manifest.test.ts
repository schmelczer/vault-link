import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEmptySyncState } from "../../src/persistence/store";
import {
    documentExclusions,
    reconcileManifest,
    resolvePaths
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
            new Map(),
            new Set()
        );

        assert.equal(next.docs.shared?.path, "local-rename.md");
        assert.equal(next.docs.remoteNew?.path, "clash.md");
        assert.equal(
            next.docs.localOnly?.path,
            "clash (conflict localOnly).md"
        );
    });

    it("preserves excluded server entries via frozen basePath and baseVersion", () => {
        const state = createEmptySyncState("test");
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
        const reconciled = reconcileManifest(
            state,
            {
                secret: {
                    path: "private/moved-remotely.md",
                    version: 3,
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
            },
            documentExclusions(
                state,
                state.remoteDocs,
                { isIgnored, isOversized: () => false },
                new Set(),
                () => false
            ),
            new Set()
        );

        // Excluded entry keeps its local path and frozen basePath/baseVersion.
        assert.equal(reconciled.docs.secret?.path, "private/secret.md");
        assert.equal(reconciled.docs.secret.basePath, "private/secret.md");
        assert.equal(reconciled.docs.secret.baseVersion, 1);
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
            ignored,
            () => false
        );
        assert.equal(excluded.get("small"), "remote");
        assert.equal(excluded.get("large"), "oversized");
        assert.equal(excluded.get("local"), "oversized");
        assert.equal(excluded.has("other"), false);

        const next = reconcileManifest(state, remote, excluded, ignored);
        assert.equal(next.docs.local?.path, "large/x");
        assert.equal(next.docs.small, undefined);
        assert.equal(next.docs.large, undefined);
        assert.equal(next.docs.other?.path, "other.md");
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
