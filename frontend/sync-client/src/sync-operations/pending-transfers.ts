import {
    type RelativePath,
    documentKeys,
    type PathInput,
    parseRelativePath
} from "../domain";
import { documentIds } from "../persistence/state";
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

        const remote = state.remoteDocs[id];
        const operation = state.inFlight?.[id];
        const path = file?.path ?? doc?.path ?? doc?.basePath ?? remote?.path;

        if (operation?.kind === "upload") {
            recordTarget(uploads, operation.path ?? path);
        } else if (operation || remote?.version !== doc?.baseVersion) {
            recordTarget(downloads, remote?.path ?? path);
        }

        const change = pendingUpload(state, id);

        if (file && doc) {
            // The live index can already contain another edit or rename.
            if (
                change ||
                file.path === dirty ||
                file.revision !== doc.fingerprint ||
                file.path !== doc.path
            ) {
                uploads.add(file.path);
            }
        } else if (
            doc?.basePath !== undefined &&
            remote &&
            ((doc.localId !== undefined && doc.observedHash !== undefined) ||
                change?.kind === "delete")
        ) {
            uploads.add(doc.basePath);
        }
    }

    for (const entry of untracked.values()) {
        if (!isBlocked(entry.path)) {
            uploads.add(entry.path);
        }
    }

    return { uploads: [...uploads], downloads: [...downloads] };
}

function recordTarget(
    targets: Set<RelativePath>,
    path: RelativePath | undefined
): void {
    if (path !== undefined) {
        targets.add(path);
    }
}
