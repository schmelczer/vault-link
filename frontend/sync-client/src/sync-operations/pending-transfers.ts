import {
    type DocumentId,
    type RelativePath,
    documentKeys,
    type PathInput,
    parseRelativePath
} from "../domain";
import { documentIds } from "../persistence/state";
import type { ClientStore } from "../persistence/store";
import { documentExclusions, type ScanExclusions } from "./manifest";
import { pendingUpload } from "./upload";

export interface IndexedFile {
    id: string;
    path: PathInput;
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
): { uploads: RelativePath[]; downloads: RelativePath[] } {
    const { documents, excludesPath } = scan;
    const uploads = new Set<RelativePath>();
    const downloads = new Set<RelativePath>();
    const untracked = new Map(
        files.map((file) => [
            file.id,
            { ...file, path: parseRelativePath(file.path) }
        ])
    );

    // A draft may not have an index entry yet. Indexed edits follow the
    // same size and document exclusions as saved files below.
    if (
        dirty !== undefined &&
        !files.some((file) => file.path === dirty) &&
        !excludesPath(dirty)
    ) {
        uploads.add(dirty);
    }

    function recordTarget(
        targets: Set<RelativePath>,
        path: RelativePath | undefined
    ): void {
        if (path !== undefined) {
            targets.add(path);
        }
    }

    function recordTransfer(
        id: DocumentId,
        file: (IndexedFile & { path: RelativePath }) | undefined
    ): void {
        const doc = lookup(state.docs, id);
        const remote = lookup(state.remoteDocs, id);
        const operation = lookup(state.inFlight, id);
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

    const ids = documentIds(state);
    for (const id of documentKeys(state.inFlight ?? {})) {
        ids.add(id);
    }

    for (const id of ids) {
        const doc = lookup(state.docs, id);
        const file =
            doc?.localId !== undefined ? untracked.get(doc.localId) : undefined;

        if (file) {
            untracked.delete(file.id);
        }

        if (documents.has(id) || (file && excludesPath(file.path, file.size))) {
            continue;
        }

        recordTransfer(id, file);
    }

    for (const entry of untracked.values()) {
        if (!excludesPath(entry.path, entry.size)) {
            uploads.add(entry.path);
        }
    }

    return { uploads: [...uploads], downloads: [...downloads] };
}

function lookup<T>(
    records: Readonly<Record<DocumentId, T>> | undefined,
    id: DocumentId
): T | undefined {
    return records && Object.hasOwn(records, id) ? records[id] : undefined;
}
