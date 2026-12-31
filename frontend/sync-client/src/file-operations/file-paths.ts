import {
    type DocumentId,
    type RelativePath,
    documentEntries,
    type PathInput,
    parseRelativePath
} from "../domain";
import { posix } from "path";
import { SyncError } from "../errors/errors";
import {
    FileKind,
    type FileSystemOperations,
    type FolderChanges
} from "./filesystem-operations";
import type { FileManifestEntries } from "../sync-operations/manifest";
import {
    PathIndex,
    arePathAliases,
    conflictsWithFolder,
    isInternalPath,
    pathsConflict
} from "../utils/portable-path";

export interface Destination {
    path: RelativePath;
    folders?: FolderChanges;
}

type DestinationCheck =
    | Destination
    | { collision: RelativePath; folder?: RelativePath };

// The server already owns this name. Move a remaining directory after the
// planned child moves and deletions. A late file needs a fresh scan.
export async function resolveIncoming(
    fs: FileSystemOperations,
    paths: Readonly<FileManifestEntries>,
    id: DocumentId,
    wanted: RelativePath,
    moved: Map<RelativePath, RelativePath>,
    signal?: AbortSignal
): Promise<Destination> {
    const first = await checkDestination(fs, wanted);
    if ("path" in first) {
        return first;
    }

    // Portable stores may report a nested child or a different spelling.
    const depth = wanted.split("/").length;
    const from = parseRelativePath(
        (first.folder ?? first.collision).split("/").slice(0, depth).join("/")
    );

    if (
        !arePathAliases(from, wanted) ||
        (await fs.stat(from))?.kind !== FileKind.Directory
    ) {
        throw SyncError.localChange(wanted);
    }

    const candidate = await directoryDestination(fs, paths, id, wanted, signal);

    signal?.throwIfAborted();
    const sibling = parseRelativePath(
        posix.join(posix.dirname(from), posix.basename(candidate))
    );

    await fs.renameDirectory(from, sibling);
    moved.set(from, candidate);

    // Recompute folder spelling changes and reject a new occupant.
    const destination = await checkDestination(fs, wanted);
    if ("collision" in destination) {
        throw SyncError.localChange(wanted);
    }

    return destination;
}

export async function resolveDestination(
    fs: FileSystemOperations,
    paths: Readonly<FileManifestEntries>,
    id: DocumentId,
    wanted: RelativePath,
    parking = false
): Promise<Destination> {
    // Parking must avoid every planned destination, even when the disk path is free.
    const first = parking ? undefined : await checkDestination(fs, wanted);
    if (first && "path" in first) {
        return first;
    }

    const occupied = new PathIndex(first ? [first.collision] : []);

    for (const [other, path] of documentEntries(paths)) {
        if (parking || other !== id) {
            occupied.reserve(path);
        }
    }

    for (;;) {
        const candidate = occupied.allocate(wanted, id);
        const result = await checkDestination(fs, candidate);

        if ("path" in result) {
            return result;
        }

        occupied.reserve(result.collision);
    }
}

export async function createParentDirectory(
    fs: FileSystemOperations,
    path: RelativePath
): Promise<void> {
    const parent = posix.dirname(path);
    if (parent !== ".") {
        await fs.createDirectory(parent);
    }
}

export async function removeEmptyParents(
    fs: FileSystemOperations,
    path: RelativePath
): Promise<void> {
    let parent = posix.dirname(path);

    while (parent !== "." && !isInternalPath(parent)) {
        if (!(await fs.removeEmptyDirectory(parent))) {
            break;
        }

        parent = posix.dirname(parent);
    }
}

async function directoryDestination(
    fs: FileSystemOperations,
    paths: Readonly<FileManifestEntries>,
    id: DocumentId,
    wanted: RelativePath,
    signal?: AbortSignal
): Promise<RelativePath> {
    const occupied = new PathIndex(Object.values(paths));
    occupied.reserve(wanted);

    for (;;) {
        signal?.throwIfAborted();

        const candidate = occupied.allocate(wanted, id, "folder");
        const result = await checkDestination(fs, candidate);
        if ("collision" in result) {
            occupied.reserve(result.collision);
            continue;
        }

        return candidate;
    }
}

async function checkDestination(
    fs: FileSystemOperations,
    path: RelativePath
): Promise<DestinationCheck> {
    if (fs.listPortablePaths) {
        const { files, folders } = await fs.listPortablePaths(path);
        return planSyncedPath(path, files, folders);
    }

    const parts = path.split("/");

    for (let i = 0; i < parts.length; i++) {
        const prefix = parts.slice(0, i + 1).join("/");
        const info = await fs.stat(prefix);

        if (info && (info.kind === FileKind.File || i === parts.length - 1)) {
            return { collision: parseRelativePath(prefix) };
        }
    }

    return { path };
}

/**
 * Plan folder capitalization changes to match an incoming file's path.
 * Report a collision if the write would conflict with an existing file or folder.
 */
function planSyncedPath(
    path: RelativePath,
    files: Iterable<PathInput>,
    folders: Iterable<PathInput>
): DestinationCheck {
    for (const file of files) {
        if (pathsConflict(path, file)) {
            return { collision: parseRelativePath(file) };
        }
    }

    const parents = path.split("/").slice(0, -1);
    const add: RelativePath[] = [];
    const remove: RelativePath[] = [];

    for (const input of folders) {
        const folder = parseRelativePath(input);
        const parts = folder.split("/");

        for (const [index, part] of parts.entries()) {
            const parent = parents[index];
            if (parent === undefined || !arePathAliases(part, parent)) {
                break;
            }

            parts[index] = parent;
        }

        const aligned = parseRelativePath(parts.join("/"));
        if (conflictsWithFolder(path, aligned)) {
            return { collision: aligned, folder };
        }

        if (folder !== aligned) {
            remove.push(folder);
            add.push(aligned);
        }
    }

    return add.length ? { path, folders: { add, remove } } : { path };
}
