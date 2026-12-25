import { documentIds, type RelativePath } from "../persistence/state";
import type { ClientStore } from "../persistence/store";
import { documentExclusions, type ScanExclusions } from "./manifest";
import { pendingUpload } from "./upload";

export interface IndexedFile {
    id: string;
    path: RelativePath;
    revision: string;
    size?: number;
}

// Relate the committed server versions and outstanding file operations to
// the current local directory. Keep the two directions separate for conflicts.
export function pendingTransfers(
    { state, files: policy }: Pick<ClientStore, "state" | "files">,
    files: readonly IndexedFile[],
    dirty?: RelativePath,
    scan: ScanExclusions = documentExclusions(state, state.remoteDocs, policy)
): { uploads: string[]; downloads: string[] } {
    const { documents, excludesPath } = scan;
    const uploads = new Set<string>();
    const downloads = new Set<string>();
    const untracked = new Map(files.map((f) => [f.id, f]));

    // A draft may not have an index entry yet. Indexed edits follow the
    // same size and document exclusions as saved files below.
    if (
        dirty !== undefined &&
        !files.some((file) => file.path === dirty) &&
        !excludesPath(dirty)
    ) {
        uploads.add(dirty);
    }

    const ids = documentIds(state);
    for (const id of Object.keys(state.inFlight ?? {})) {
        ids.add(id);
    }

    for (const id of ids) {
        const doc = lookup(state.docs, id);
        const remote = lookup(state.remoteDocs, id);
        const operation = lookup(state.inFlight, id);
        const file =
            doc?.localId !== undefined ? untracked.get(doc.localId) : undefined;

        if (file) {
            untracked.delete(file.id);
        }

        if (documents.has(id) || (file && excludesPath(file.path, file.size))) {
            continue;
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
            (doc.localId !== undefined || change?.kind === "delete")
        ) {
            uploads.add(doc.basePath);
        }
    }

    for (const entry of untracked.values()) {
        if (!excludesPath(entry.path, entry.size)) {
            uploads.add(entry.path);
        }
    }

    return { uploads: [...uploads], downloads: [...downloads] };
}

function lookup<T>(
    records: Readonly<Record<string, T>> | undefined,
    id: string
): T | undefined {
    return records && Object.hasOwn(records, id) ? records[id] : undefined;
}
