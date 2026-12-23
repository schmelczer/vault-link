import {
    documentIds,
    type RelativePath,
    type SyncSnapshot
} from "../persistence/state";

export interface IndexedFile {
    id: string;
    path: RelativePath;
    revision: string;
}

// Relate the committed server versions and outstanding file operations to
// the current local directory. Keep the two directions separate for conflicts.
export function pendingTransfers(
    state: SyncSnapshot,
    files: readonly IndexedFile[],
    dirty?: RelativePath
): { uploads: string[]; downloads: string[] } {
    const uploads = new Set<string>();
    const downloads = new Set<string>();
    const untracked = new Map(files.map((f) => [f.id, f]));

    if (dirty !== undefined) {
        uploads.add(dirty);
    }

    const ids = documentIds(state);
    for (const id of Object.keys(state.inFlight ?? {})) {
        ids.add(id);
    }

    for (const id of ids) {
        const doc = Object.hasOwn(state.docs, id) ? state.docs[id] : undefined;
        const remote = Object.hasOwn(state.remoteDocs, id)
            ? state.remoteDocs[id]
            : undefined;
        const operation =
            state.inFlight && Object.hasOwn(state.inFlight, id)
                ? state.inFlight[id]
                : undefined;
        const file =
            doc?.localId !== undefined ? untracked.get(doc.localId) : undefined;

        if (file) {
            untracked.delete(file.id);
        }

        const path = file?.path ?? doc?.path ?? doc?.basePath ?? remote?.path;

        if (operation?.kind === "upload") {
            const target = operation.path ?? path;
            if (target !== undefined) {
                uploads.add(target);
            }
        } else if (operation || remote?.version !== doc?.baseVersion) {
            const target = remote?.path ?? path;
            if (target !== undefined) {
                downloads.add(target);
            }
        }

        if (
            file &&
            doc &&
            (file.revision !== doc.fingerprint || file.path !== doc.basePath)
        ) {
            uploads.add(file.path);
        } else if (
            !file &&
            doc?.basePath !== undefined &&
            (doc.localId !== undefined || doc.path === undefined) &&
            remote
        ) {
            uploads.add(doc.basePath);
        }
    }

    for (const entry of untracked.values()) {
        uploads.add(entry.path);
    }

    return { uploads: [...uploads], downloads: [...downloads] };
}
