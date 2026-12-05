import { cloneFileState } from "../persistence/database";
import type { FileManifest } from "../services/types/FileManifest";
import type {
    DocumentId,
    FileState,
    RelativePath
} from "../persistence/database";
import type { FileManifestEntries } from "../types/file-manifest-entries";
import {
    allocatePortablePath,
    validatePortablePaths
} from "../utils/portable-path";

export function validateFileManifest(entries: FileManifestEntries): void {
    validatePortablePaths(Object.values(entries));
}

export function haveSameEntries(
    a: FileManifestEntries,
    b: FileManifestEntries
): boolean {
    return (
        Object.keys(a).length === Object.keys(b).length &&
        Object.keys(a).every((id) => a[id] === b[id])
    );
}

export function resolvePaths(
    proposed: FileManifestEntries,
    remote: FileManifestEntries,
    protectedIds: readonly DocumentId[] = [],
    reservedPaths: readonly RelativePath[] = []
): FileManifestEntries {
    const result: FileManifestEntries = {};
    for (const id of protectedIds) {
        if (proposed[id] !== undefined) {
            result[id] = proposed[id];
        }
    }

    const occupied = [...Object.values(result), ...reservedPaths];

    const entries = Object.entries(proposed).sort(
        ([aId, aPath], [bId, bPath]) => {
            // Preserve remote paths first, then break ties by document ID.
            const aMatchesRemote = remote[aId] === aPath;
            const bMatchesRemote = remote[bId] === bPath;
            if (aMatchesRemote !== bMatchesRemote) {
                return aMatchesRemote ? -1 : 1;
            }

            if (aId < bId) {
                return -1;
            }

            if (aId > bId) {
                return 1;
            }

            return 0;
        }
    );

    for (const [id, path] of entries) {
        if (result[id] !== undefined) {
            continue;
        }

        result[id] = allocatePortablePath(path, id, occupied);
        occupied.push(result[id]);
    }

    return result;
}

export function mergeFileManifests(
    base: FileManifestEntries,
    local: FileManifestEntries,
    remote: FileManifestEntries
): FileManifestEntries {
    const proposed: FileManifestEntries = {};

    for (const id of new Set([
        ...Object.keys(base),
        ...Object.keys(local),
        ...Object.keys(remote)
    ])) {
        const path = remote[id] === base[id] ? local[id] : remote[id];

        if (path !== undefined) {
            proposed[id] = path;
        }
    }

    return resolvePaths(proposed, remote);
}

// Merge remote paths while retaining excluded occupants and their original bases.
export function reconcileFileManifest(
    state: FileState,
    remote: FileManifest,
    isIgnored: (path: RelativePath) => boolean,
    ignoredFiles: ReadonlySet<RelativePath>
): FileState {
    const next = cloneFileState(state);
    const before = next.actualFileManifest;
    const base = { ...next.parentFileManifest.entries };
    for (const [id, path] of Object.entries(before)) {
        if (next.documents[id]?.base?.vaultUpdateId === null) {
            // A clean file from abandoned history follows the restored server's
            // membership, including a deletion predating its creation.
            base[id] ??= path;
        }
    }

    for (const [id, path] of Object.entries(next.excluded ?? {})) {
        if (path === null) {
            Reflect.deleteProperty(base, id);
        } else {
            base[id] = path;
        }
    }

    const previousManifest = next.parentFileManifest.entries;
    next.actualFileManifest = mergeFileManifests(
        base,
        next.actualFileManifest,
        remote.entries
    );
    next.parentFileManifest = remote;
    for (const [id, oldPath] of Object.entries(before)) {
        const path = next.actualFileManifest[id];
        if (
            isIgnored(oldPath) ||
            ignoredFiles.has(oldPath) ||
            (path !== undefined && isIgnored(path))
        ) {
            next.excluded ??= {};
            if (next.excluded[id] === undefined) {
                next.excluded[id] = previousManifest[id] ?? null;
            }

            next.actualFileManifest[id] = oldPath;
        } else {
            delete next.excluded?.[id];
        }
    }

    for (const [id, path] of Object.entries(next.excluded ?? {})) {
        if (before[id] === undefined && (path === null || !isIgnored(path))) {
            delete next.excluded?.[id];
        }
    }

    next.actualFileManifest = resolvePaths(
        next.actualFileManifest,
        remote.entries,
        Object.keys(next.excluded ?? {}),
        [...ignoredFiles]
    );

    // Conflict names must not make an ignored server document eligible.
    for (const [id, path] of Object.entries(remote.entries)) {
        if (isIgnored(path) && next.documents[id]?.observedHash === undefined) {
            next.excluded ??= {};
            if (next.excluded[id] === undefined) {
                next.excluded[id] = previousManifest[id] ?? null;
            }
        }
    }

    return next;
}

export function buildUploadManifest(
    state: FileState,
    ignoredFiles: ReadonlySet<RelativePath>
): FileManifestEntries {
    // Do not publish a new document until its initial content is acknowledged.
    const entries = { ...state.actualFileManifest };
    for (const id of Object.keys(state.excluded ?? {})) {
        const remotePath = state.parentFileManifest.entries[id];
        if (remotePath === undefined) {
            Reflect.deleteProperty(entries, id);
        } else {
            entries[id] = remotePath;
        }
    }

    for (const id of Object.keys(entries)) {
        if (
            !state.documents[id]?.base &&
            state.parentFileManifest.entries[id] === undefined
        ) {
            Reflect.deleteProperty(entries, id);
        }
    }

    return resolvePaths(
        entries,
        state.parentFileManifest.entries,
        Object.keys(state.excluded ?? {}),
        [
            ...ignoredFiles,
            ...Object.keys(state.excluded ?? {}).flatMap((id) =>
                state.actualFileManifest[id] !== undefined &&
                state.actualFileManifest[id] !== ""
                    ? [state.actualFileManifest[id]]
                    : []
            )
        ]
    );
}
