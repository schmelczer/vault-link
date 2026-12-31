import {
    type DocumentId,
    type RelativePath,
    documentKeys,
    type PathInput,
    parseRelativePath
} from "../domain";
import { documentIds, type SyncSnapshot } from "../persistence/state";
import type { ClientStore } from "../persistence/store";
import type { Scan } from "./manifest";
import { pendingUpload } from "./document-policy";

export interface IndexedFile {
    id: string;
    path: PathInput;
    revision: string;
}

export interface PendingTransfers {
    uploads: RelativePath[];
    downloads: RelativePath[];
}

// Relate the committed server versions and outstanding file operations to
// the current local directory. Keep the two directions separate for conflicts.
export function pendingTransfers(
    store: ClientStore,
    files: readonly IndexedFile[],
    dirty?: RelativePath,
    scan?: Scan
): PendingTransfers {
    const { state } = store;
    const isBlocked = (path: RelativePath): boolean =>
        scan?.isBlocked(path) ?? store.isMetadata(path);

    const uploads = new Set<RelativePath>();
    const downloads = new Set<RelativePath>();
    const untracked = new Map(
        files.map((file) => [
            file.id,
            { ...file, path: parseRelativePath(file.path) }
        ])
    );

    // A draft may not have an index entry yet.
    if (
        dirty !== undefined &&
        !files.some((file) => file.path === dirty) &&
        !isBlocked(dirty)
    ) {
        uploads.add(dirty);
    }

    function recordPending(id: DocumentId, indexedPath?: RelativePath): void {
        const doc = state.docs[id];
        const remote = state.remoteDocs[id];
        const operation = state.inFlight?.[id];
        const path = indexedPath ?? doc?.path ?? doc?.basePath ?? remote?.path;

        if (operation?.kind === "upload") {
            recordTarget(uploads, operation.path ?? path);
        } else if (operation || remote?.version !== doc?.baseVersion) {
            recordTarget(downloads, remote?.path ?? path);
        }
    }

    const ids = documentIds(state);
    for (const id of documentKeys(state.inFlight ?? {})) {
        ids.add(id);
    }

    for (const id of ids) {
        const doc = state.docs[id];
        const file =
            doc?.localId !== undefined ? untracked.get(doc.localId) : undefined;

        if (file) {
            untracked.delete(file.id);
        }

        if (
            scan?.blockedIds.has(id) === true ||
            (file && isBlocked(file.path))
        ) {
            continue;
        }

        recordPending(id, file?.path);
        recordTarget(uploads, localUploadPath(state, id, file, dirty));
    }

    for (const entry of untracked.values()) {
        if (!isBlocked(entry.path)) {
            uploads.add(entry.path);
        }
    }

    return { uploads: [...uploads], downloads: [...downloads] };
}

function localUploadPath(
    state: SyncSnapshot,
    id: DocumentId,
    file: (IndexedFile & { path: RelativePath }) | undefined,
    dirty: RelativePath | undefined
): RelativePath | undefined {
    const doc = state.docs[id];
    const change = pendingUpload(state, id);

    if (file && doc) {
        // The live index can already contain another edit or rename.
        const edited = file.path === dirty || file.revision !== doc.fingerprint;
        return change || edited || file.path !== doc.path
            ? file.path
            : undefined;
    }

    const removed =
        doc?.localId !== undefined && doc.observedHash !== undefined;
    return state.remoteDocs[id] && (removed || change?.kind === "delete")
        ? doc?.basePath
        : undefined;
}

function recordTarget(
    targets: Set<RelativePath>,
    path: RelativePath | undefined
): void {
    if (path !== undefined) {
        targets.add(path);
    }
}
