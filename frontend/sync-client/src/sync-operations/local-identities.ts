import {
    cloneFileState,
    type DocumentId,
    type FileState,
    type RelativePath
} from "../persistence/database";
import type { FileManifestEntries } from "../types/file-manifest-entries";
import { EMPTY_HASH } from "../utils/hash";
import type { DiskInventory } from "./disk-inventory";
import { findUntrackedRemoteDocument } from "./local-events";

/** Reconstruct identities from observations; callers supply all fresh identities. */
export function reconstructLocalFiles(
    state: FileState,
    inventory: DiskInventory,
    isIgnored: (path: RelativePath) => boolean,
    createId: () => DocumentId,
    initialEntries?: FileManifestEntries
): FileState {
    const next = cloneFileState(state);
    assignFileIdentities(next, inventory, isIgnored, createId, initialEntries);
    updateObservedFiles(next, inventory, isIgnored, createId);
    return next;
}

// Infer a move only when both its missing identity and new hash match uniquely.
function assignFileIdentities(
    next: FileState,
    { present, hashes }: DiskInventory,
    isIgnored: (path: RelativePath) => boolean,
    createId: () => DocumentId,
    initialEntries?: FileManifestEntries
): void {
    const missing = new Set(
        Object.entries(next.actualFileManifest)
            .filter(
                ([id, path]) =>
                    next.documents[id]?.observedHash !== undefined &&
                    !isIgnored(path) &&
                    !present.has(path)
            )
            .map(([id]) => id)
    );
    const knownPaths = new Set(Object.values(next.actualFileManifest));
    const unknown = [...hashes.entries()].filter(
        ([path]) => !knownPaths.has(path)
    );

    for (const [path, digest] of unknown) {
        const matches = [...missing].filter(
            (id) => next.documents[id]?.observedHash === digest
        );
        const matchingPaths = unknown.filter(
            ([, otherHash]) => otherHash === digest
        );
        let id: DocumentId | undefined = undefined;
        const [onlyMatch] = matches;
        if (
            digest !== EMPTY_HASH &&
            matches.length === 1 &&
            onlyMatch !== undefined &&
            matchingPaths.length === 1
        ) {
            id = onlyMatch;
            missing.delete(id);
        } else {
            id = findUntrackedRemoteDocument(
                next.actualFileManifest,
                path,
                initialEntries
            );
        }

        id ??= createId();
        next.actualFileManifest[id] = path;
        next.documents[id] ??= { observedHash: "" };
    }

    for (const id of missing) {
        Reflect.deleteProperty(next.actualFileManifest, id);
    }
}

function updateObservedFiles(
    next: FileState,
    { hashes, ignoredFiles }: DiskInventory,
    isIgnored: (path: RelativePath) => boolean,
    createId: () => DocumentId
): void {
    for (const [id, path] of Object.entries(next.actualFileManifest)) {
        if (ignoredFiles.has(path) || isIgnored(path)) {
            next.excluded ??= {};
            if (next.excluded[id] === undefined) {
                next.excluded[id] = next.parentFileManifest.entries[id] ?? null;
            }
        }

        const digest = hashes.get(path);
        if (digest === undefined) {
            continue;
        }

        const document = (next.documents[id] ??= {});
        if (document.application) {
            if (document.application.resultHash === digest) {
                document.base = { ...document.application.base };
            }

            delete document.application;
        }

        if (
            document.base?.vaultUpdateId === null &&
            document.base.hash !== digest
        ) {
            const recoveredId = createId();
            next.actualFileManifest[recoveredId] = path;
            next.documents[recoveredId] = { observedHash: digest };
            const remotePath = next.parentFileManifest.entries[id];
            if (remotePath === undefined) {
                Reflect.deleteProperty(next.actualFileManifest, id);
            } else {
                // Keep restored content unmaterialized; the edited file now has its own ID.
                next.actualFileManifest[id] = remotePath;
                delete document.observedHash;
            }
        } else {
            document.observedHash = digest;
        }
    }
}
