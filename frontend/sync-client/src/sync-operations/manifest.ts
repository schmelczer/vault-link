import type {
    DocState,
    DocumentId,
    RelativePath,
    SyncState
} from "../persistence/store";
import type { FileManifest } from "../services/types/FileManifest";
import type { FileManifestDelta } from "../services/types/FileManifestDelta";
import type { PushFileManifest } from "../services/types/PushFileManifest";
import type { FileManifestEntries } from "../types/file-manifest-entries";
import {
    allocatePortablePath,
    validatePortablePaths
} from "../utils/portable-path";

export interface UploadManifestPlan {
    entries: FileManifestEntries;
    directories: RelativePath[];
    changes: Record<string, string | null>;
    directoryChanges: Record<string, boolean>;
}

export function validateFileManifest(
    entries: FileManifestEntries,
    directories: readonly string[] = []
): void {
    validatePortablePaths(Object.values(entries), directories);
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

export function isDirectoryIgnored(
    path: string,
    isIgnored: (path: string) => boolean
): boolean {
    return isIgnored(path) || isIgnored(path + "/");
}

export function isDocExcluded(
    doc: Readonly<DocState> | undefined,
    remotePath: RelativePath | undefined,
    isIgnored: (path: RelativePath) => boolean,
    ignoredFiles: ReadonlySet<RelativePath>
): boolean {
    if (
        doc?.path !== undefined &&
        (isIgnored(doc.path) || ignoredFiles.has(doc.path))
    ) {
        return true;
    }

    if (remotePath !== undefined && isIgnored(remotePath)) {
        const movedOutOfIgnored =
            doc?.observedHash !== undefined &&
            doc.path !== undefined &&
            doc.basePath === remotePath;
        if (!movedOutOfIgnored) {
            return true;
        }
    }

    return (
        doc?.path === undefined &&
        doc?.basePath !== undefined &&
        isIgnored(doc.basePath)
    );
}

export function hasPendingManifestReconciliation(
    state: Readonly<SyncState>,
    isIgnored: (path: RelativePath) => boolean,
    ignoredFiles: ReadonlySet<RelativePath>
): boolean {
    const remoteEntries = state.remoteManifest.entries;
    for (const id of new Set([
        ...Object.keys(remoteEntries),
        ...Object.keys(state.docs)
    ])) {
        const doc = state.docs[id];
        const remotePath = remoteEntries[id];
        if (
            !isDocExcluded(doc, remotePath, isIgnored, ignoredFiles) &&
            doc?.basePath !== remotePath
        ) {
            return true;
        }
    }

    return false;
}

export function parentDirectoryPaths(paths: Iterable<string>): Set<string> {
    const result = new Set<string>();
    for (const path of paths) {
        for (
            let end = path.lastIndexOf("/");
            end >= 0;
            end = path.lastIndexOf("/", end - 1)
        ) {
            const directory = path.slice(0, end);
            if (result.has(directory)) {
                break;
            }

            result.add(directory);
        }
    }

    return result;
}

export function manifestDirectories(manifest: FileManifest): Set<string> {
    const explicit = manifest.directories ?? [];
    return new Set([
        ...explicit,
        ...parentDirectoryPaths([
            ...Object.values(manifest.entries),
            ...explicit
        ])
    ]);
}

export function diffManifestEntries(
    parent: FileManifestEntries,
    entries: FileManifestEntries
): Record<string, string | null> {
    const changes: Record<string, string | null> = {};
    for (const id of new Set([
        ...Object.keys(parent),
        ...Object.keys(entries)
    ])) {
        if (parent[id] !== entries[id]) {
            changes[id] = entries[id] ?? null;
        }
    }

    return changes;
}

export function diffManifestDirectories(
    parentDirectories: readonly string[],
    nextDirectories: readonly string[]
): Record<string, boolean> {
    const parent = new Set(parentDirectories);
    const next = new Set(nextDirectories);
    const changes = new Map<string, boolean>();
    for (const path of new Set([...parent, ...next])) {
        if (parent.has(path) !== next.has(path)) {
            changes.set(path, next.has(path));
        }
    }

    return Object.fromEntries(changes);
}

export function applyManifestUpdate(
    parent: FileManifest,
    request: PushFileManifest | FileManifestDelta,
    fileManifestId: number
): FileManifest {
    const entries = { ...parent.entries };
    for (const [id, path] of Object.entries(request.changes)) {
        if (path === null) {
            Reflect.deleteProperty(entries, id);
        } else {
            entries[id] = path;
        }
    }

    const directories = new Set(parent.directories);
    for (const [path, present] of Object.entries(
        request.directoryChanges ?? {}
    )) {
        if (present === true) {
            directories.add(path);
        } else {
            directories.delete(path);
        }
    }

    return {
        fileManifestId,
        entries,
        ...(directories.size > 0
            ? { directories: [...directories].sort() }
            : {})
    };
}

export function resolvePaths(
    proposed: FileManifestEntries,
    remote: FileManifestEntries,
    protectedIds: readonly DocumentId[] = [],
    reservedPaths: readonly RelativePath[] = [],
    reservedDirectories: readonly RelativePath[] = []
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

        const blockers = reservedDirectories.filter(
            (directory) => !path.startsWith(directory + "/")
        );
        result[id] = allocatePortablePath(path, id, [...occupied, ...blockers]);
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

/**
 * Reconcile incoming remote manifest and directories against local state.
 * Excluded documents keep their local paths and freeze `doc.basePath` so
 * three-way reconciliation resumes accurately when they become eligible.
 */
export function reconcileManifest(
    state: Readonly<SyncState>,
    remote: FileManifest,
    isIgnored: (path: RelativePath) => boolean,
    ignoredFiles: ReadonlySet<RelativePath>
): SyncState {
    const next: SyncState = structuredClone(state);
    const previousRemote = state.remoteManifest;
    const allIds = new Set([
        ...Object.keys(next.docs),
        ...Object.keys(remote.entries)
    ]);

    const proposed: FileManifestEntries = {};
    const protectedIds: DocumentId[] = [];
    const excludedServerPaths: RelativePath[] = [];

    for (const id of allIds) {
        const doc = next.docs[id];
        const oldPath = doc?.path;
        const remotePath = remote.entries[id];
        // A clean file from abandoned history follows the restored server's membership.
        const basePath =
            doc?.recoveryHash !== undefined && oldPath !== undefined
                ? (doc.basePath ?? oldPath)
                : doc?.basePath;

        const chosen = remotePath === basePath ? oldPath : remotePath;
        const excluded =
            isDocExcluded(doc, remotePath, isIgnored, ignoredFiles) ||
            (chosen !== undefined && isIgnored(chosen));

        if (excluded) {
            if (oldPath !== undefined) {
                proposed[id] = oldPath;
                protectedIds.push(id);
            }

            if (remotePath !== undefined && remotePath !== oldPath) {
                excludedServerPaths.push(remotePath);
            }
        } else {
            if (chosen !== undefined) {
                proposed[id] = chosen;
            }

            if (chosen !== undefined || remotePath !== undefined) {
                const entry = (next.docs[id] ??= {});
                if (remotePath !== undefined) {
                    entry.basePath = remotePath;
                } else {
                    delete entry.basePath;
                }
            } else if (doc) {
                delete doc.basePath;
            }
        }
    }

    const resolved = resolvePaths(
        proposed,
        remote.entries,
        protectedIds,
        [...ignoredFiles, ...excludedServerPaths],
        (remote.directories ?? []).filter((path) =>
            isDirectoryIgnored(path, isIgnored)
        )
    );

    for (const id of allIds) {
        const path = resolved[id];
        const doc = next.docs[id];
        if (path !== undefined) {
            const entry = (next.docs[id] ??= {});
            if (entry.path !== path) {
                delete entry.fingerprint;
            }

            entry.path = path;
        } else if (doc) {
            delete doc.path;
            delete doc.observedHash;
            delete doc.fingerprint;
        }
    }

    next.remoteManifest = structuredClone(remote);
    next.directories = reconcileDirectories(
        state,
        previousRemote,
        remote,
        [...Object.values(resolved), ...excludedServerPaths, ...ignoredFiles],
        ignoredFiles,
        isIgnored
    );
    return next;
}

export function reconcileDirectories(
    state: Readonly<SyncState>,
    baseManifest: FileManifest,
    remote: FileManifest,
    targetFiles: readonly string[],
    ignoredFiles: ReadonlySet<string>,
    isIgnored: (path: string) => boolean
): string[] {
    const base = manifestDirectories(baseManifest);
    const incoming = manifestDirectories(remote);
    const local = new Set(state.directories);
    const localParents = parentDirectoryPaths([
        ...local,
        ...Object.values(state.docs).flatMap((doc) =>
            doc.observedHash !== undefined && doc.path !== undefined
                ? [doc.path]
                : []
        ),
        ...ignoredFiles
    ]);
    const localLeaves = [...local].filter((path) => !localParents.has(path));
    const explicit = [
        ...new Set([...localLeaves, ...(remote.directories ?? [])])
    ].filter(
        (path) =>
            !isDirectoryIgnored(path, isIgnored) &&
            (base.has(path) === incoming.has(path)
                ? local.has(path) || localParents.has(path)
                : incoming.has(path))
    );
    const desired = [
        ...new Set([...explicit, ...parentDirectoryPaths(explicit)])
    ];

    const fileParents = parentDirectoryPaths(targetFiles);
    const allocated = new Map<string, string>();
    const occupiedDirectories = new Set<string>();
    desired.sort(
        (a, b) =>
            a.split("/").length - b.split("/").length ||
            Number(incoming.has(b)) - Number(incoming.has(a)) ||
            (a < b ? -1 : a > b ? 1 : 0)
    );
    for (const path of desired) {
        const slash = path.lastIndexOf("/");
        const parent = path.slice(0, slash);
        const proposed =
            slash < 0
                ? path
                : (allocated.get(parent) ?? parent) + path.slice(slash);
        if (fileParents.has(proposed) && !occupiedDirectories.has(proposed)) {
            allocated.set(path, proposed);
            occupiedDirectories.add(proposed);
            continue;
        }

        const wanted = allocatePortablePath(proposed, "directory", []);
        const occupied = targetFiles.filter(
            (file) => !file.startsWith(wanted + "/")
        );
        for (const directory of occupiedDirectories) {
            if (!wanted.startsWith(directory + "/")) {
                occupied.push(directory);
            }
        }

        const resolved = allocatePortablePath(wanted, "directory", occupied);
        allocated.set(path, resolved);
        occupiedDirectories.add(resolved);
    }

    return [...occupiedDirectories].sort();
}

export function buildUploadDirectories(
    state: Readonly<SyncState>,
    isIgnored: (path: string) => boolean
): string[] {
    const { directories } = state;
    const implicit = parentDirectoryPaths([
        ...Object.values(state.docs).flatMap((doc) =>
            doc.path !== undefined ? [doc.path] : []
        ),
        ...directories
    ]);
    const explicit = directories.filter(
        (path) => !implicit.has(path) && !isDirectoryIgnored(path, isIgnored)
    );
    const retained = (state.remoteManifest.directories ?? []).filter((path) =>
        isDirectoryIgnored(path, isIgnored)
    );
    return [...new Set([...explicit, ...retained])].sort();
}

export function buildUploadManifest(
    state: Readonly<SyncState>,
    ignoredFiles: ReadonlySet<RelativePath>,
    isIgnored: (path: RelativePath) => boolean
): UploadManifestPlan {
    const remoteEntries = state.remoteManifest.entries;
    const proposed: FileManifestEntries = {};
    const protectedIds: DocumentId[] = [];
    const excludedLocalPaths: RelativePath[] = [];

    for (const id of new Set([
        ...Object.keys(state.docs),
        ...Object.keys(remoteEntries)
    ])) {
        const doc = state.docs[id];
        const remotePath = remoteEntries[id];
        if (isDocExcluded(doc, remotePath, isIgnored, ignoredFiles)) {
            if (remotePath !== undefined) {
                proposed[id] = remotePath;
                protectedIds.push(id);
            }

            if (doc?.path !== undefined && doc.path !== "") {
                excludedLocalPaths.push(doc.path);
            }

            continue;
        }

        if (doc?.path === undefined) {
            continue;
        }

        // Never publish a new document until its initial content upload is acknowledged.
        if (doc.baseContent === undefined && remotePath === undefined) {
            continue;
        }

        proposed[id] = doc.path;
    }

    const entries = resolvePaths(proposed, remoteEntries, protectedIds, [
        ...ignoredFiles,
        ...excludedLocalPaths
    ]);
    const directories = buildUploadDirectories(state, isIgnored);
    validateFileManifest(entries, directories);
    const changes = diffManifestEntries(remoteEntries, entries);
    const directoryChanges = diffManifestDirectories(
        state.remoteManifest.directories ?? [],
        directories
    );
    return { entries, directories, changes, directoryChanges };
}

export function localFileManifestEntries(
    state: Readonly<SyncState>
): FileManifestEntries {
    const entries: FileManifestEntries = {};
    for (const [id, doc] of Object.entries(state.docs)) {
        if (doc.path !== undefined) {
            entries[id] = doc.path;
        }
    }

    return entries;
}
