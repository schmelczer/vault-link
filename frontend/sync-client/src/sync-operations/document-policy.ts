import type { ContentHash, DocumentId, RelativePath } from "../domain";
import {
    sharedContentHash,
    type DocumentBase,
    type DocState,
    type MaterializedFile,
    type RemoteDocMeta,
    type SyncSnapshot
} from "../persistence/state";

export interface PendingMove {
    id: DocumentId;
    from: RelativePath | undefined;
    to: RelativePath;
    kind: "write" | "rename";
}

type PathDecision =
    | { kind: "keep"; path: RelativePath }
    | { kind: "remove" | "fork"; path?: never };

// The server cannot reuse a deleted ID. A surviving edit or rename gets
// a new ID and takes part in the next round of name allocation.
export function resolvePath(
    local: DocState | undefined,
    remote: RemoteDocMeta | undefined
): PathDecision {
    if (!remote && local?.basePath !== undefined) {
        const changed =
            local.kind === "present" &&
            (local.path !== local.basePath ||
                local.observedHash !== sharedContentHash(local));

        return { kind: changed ? "fork" : "remove" };
    }

    if (remote && remote.path !== local?.basePath) {
        return { kind: "keep", path: remote.path };
    }

    if (local && local.kind !== "absent") {
        return { kind: "keep", path: local.path };
    }

    // A remote edit wins over a local deletion.
    if (remote && remote.contentVersion !== local?.baseContent?.version) {
        return { kind: "keep", path: remote.path };
    }

    return { kind: "remove" };
}

export function chooseContent(
    local: ContentHash | undefined,
    remote: ContentHash,
    shared: ContentHash | undefined
): "keep" | "replace" | "conflict" {
    if (local === undefined) {
        return "replace";
    }

    if (local === remote || remote === shared) {
        return "keep";
    }

    return local === shared ? "replace" : "conflict";
}

// Watcher fast paths and the activity view need the same definition of clean.
export function matchesSnapshot(
    doc: DocState | undefined,
    remote: RemoteDocMeta | undefined,
    path: RelativePath
): doc is DocumentBase & MaterializedFile {
    return (
        doc?.kind === "present" &&
        doc.path === path &&
        remote?.path === path &&
        doc.baseVersion === remote.version &&
        doc.baseContent?.version === remote.contentVersion &&
        doc.observedHash === doc.baseContent.hash
    );
}

// Once remote changes have been applied, any remaining difference is local.
export function pendingUpload(
    state: SyncSnapshot,
    id: DocumentId
):
    | PendingMove
    | { kind: "delete"; id: DocumentId; path: RelativePath }
    | undefined {
    const doc = state.docs[id];
    const remote = state.remoteDocs[id];

    // During a download the disk can already have the new name while
    // remoteDocs still describes the previous checkpoint.
    const pathsCurrent = state.pendingStateTag === undefined;

    if (!doc || doc.kind === "absent") {
        return pathsCurrent && remote
            ? { kind: "delete", id, path: remote.path }
            : undefined;
    }

    const needsContent =
        doc.kind === "present" &&
        (doc.observedHash !== doc.baseContent?.hash ||
            (pathsCurrent && !remote));
    const needsRename =
        pathsCurrent && remote !== undefined && doc.path !== remote.path;

    if (!needsContent && !needsRename) {
        return undefined;
    }

    return {
        id,
        from: remote?.path,
        to: doc.path,
        kind: needsContent ? "write" : "rename"
    };
}
