import type { RelativePath, StoredDatabase } from "../persistence/database";
import { SyncEventType } from "../services/protocol-types";

export interface DocumentStatusContext {
    hasScanned: boolean;
    pendingPaths: ReadonlySet<RelativePath>;
    ignoredFiles: ReadonlySet<RelativePath>;
    isIgnored: (path: RelativePath) => boolean;
}

/** Report the last observed state; pending notifications and exclusions are never current. */
export function isDocumentUpToDate(
    state: StoredDatabase,
    path: RelativePath,
    context: DocumentStatusContext
): boolean {
    if (
        state.lastSeenUpdateId === undefined ||
        !context.hasScanned ||
        context.pendingPaths.has(path) ||
        context.ignoredFiles.has(path) ||
        context.isIgnored(path)
    ) {
        return false;
    }

    const id = Object.keys(state.actualFileManifest).find(
        (documentId) => state.actualFileManifest[documentId] === path
    );
    if (id === undefined) {
        return false;
    }

    const document = state.documents[id];
    if (
        document?.observedHash === undefined ||
        !document.base ||
        document.observedHash !== document.base.hash ||
        state.parentFileManifest.entries[id] !== path
    ) {
        return false;
    }

    const { remote } = document;
    if (remote && remote.vaultUpdateId > (document.base.vaultUpdateId ?? 0)) {
        return false;
    }

    const { pending } = state;
    if (pending?.type === SyncEventType.Content && pending.documentId === id) {
        return false;
    }

    if (
        pending?.type === SyncEventType.FileManifest &&
        pending.request.entries[id] !== state.parentFileManifest.entries[id]
    ) {
        return false;
    }

    return true;
}
