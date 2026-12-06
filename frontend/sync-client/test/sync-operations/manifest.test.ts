import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEmptySyncState } from "../../src/persistence/store";
import {
    applyManifestUpdate,
    buildUploadManifest,
    reconcileManifest,
    resolvePaths
} from "../../src/sync-operations/manifest";

describe("manifest reconciliation and delta uploads", () => {
    it("merges independent local and remote changes and resolves path conflicts deterministically", () => {
        const state = createEmptySyncState("test");
        state.remoteManifest = {
            fileManifestId: 1,
            entries: { shared: "shared.md" }
        };
        state.docs = {
            shared: {
                basePath: "shared.md",
                path: "local-rename.md",
                observedHash: "h1"
            },
            localOnly: {
                path: "clash.md",
                observedHash: "h2"
            }
        };

        const next = reconcileManifest(
            state,
            {
                fileManifestId: 2,
                entries: {
                    shared: "shared.md",
                    remoteNew: "clash.md"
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

    it("preserves excluded server entries via frozen basePath and uploads compact deltas", () => {
        const state = createEmptySyncState("test");
        state.remoteManifest = {
            fileManifestId: 2,
            entries: {
                secret: "private/secret.md",
                note: "note.md"
            },
            directories: ["empty-dir"]
        };
        state.directories = ["empty-dir", "new-dir"];
        state.docs = {
            secret: {
                basePath: "private/secret.md",
                path: "private/secret.md",
                observedHash: "h-secret",
                baseContent: { version: 1, hash: "h-secret" }
            },
            note: {
                basePath: "note.md",
                path: "renamed.md",
                observedHash: "h-note",
                baseContent: { version: 1, hash: "h-note" }
            }
        };

        const isIgnored = (path: string): boolean =>
            path.startsWith("private/");
        const plan = buildUploadManifest(state, new Set(), isIgnored);

        // Excluded server entry is preserved untouched; only note and new-dir appear in delta.
        assert.deepEqual(plan.changes, { note: "renamed.md" });
        assert.deepEqual(plan.directoryChanges, { "new-dir": true });
        assert.equal(plan.entries.secret, "private/secret.md");

        const applied = applyManifestUpdate(
            state.remoteManifest,
            {
                requestId: "r1",
                parentFileManifestId: 2,
                changes: plan.changes,
                directoryChanges: plan.directoryChanges
            },
            3
        );
        assert.equal(applied.fileManifestId, 3);
        assert.deepEqual(applied.entries, {
            secret: "private/secret.md",
            note: "renamed.md"
        });
        assert.deepEqual(applied.directories, ["empty-dir", "new-dir"]);
    });

    it("keeps reserved paths occupied by ignored local files", () => {
        const resolved = resolvePaths(
            { a: "ignored.md" },
            {},
            [],
            ["ignored.md"],
            []
        );
        assert.equal(resolved.a, "ignored (conflict a).md");
    });
});
