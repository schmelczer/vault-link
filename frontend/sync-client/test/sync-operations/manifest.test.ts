import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEmptySyncState } from "../../src/persistence/store";
import {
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
                    contentSize: 5
                },
                remoteNew: {
                    path: "clash.md",
                    version: 2,
                    contentVersion: 2,
                    contentSize: 5
                }
            },
            () => false,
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
                contentSize: 5
            },
            note: {
                path: "note.md",
                version: 2,
                contentVersion: 2,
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
                    contentSize: 5
                },
                note: {
                    path: "note.md",
                    version: 2,
                    contentVersion: 2,
                    contentSize: 5
                }
            },
            isIgnored,
            new Set()
        );

        // Excluded entry keeps its local path and frozen basePath/baseVersion.
        assert.equal(reconciled.docs.secret?.path, "private/secret.md");
        assert.equal(reconciled.docs.secret.basePath, "private/secret.md");
        assert.equal(reconciled.docs.secret.baseVersion, 1);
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
