import { posix } from "path";
import {
    FileKind,
    type FileSystemOperations,
    type FolderChanges
} from "./filesystem-operations";
import type { FileManifestEntries } from "../sync-operations/manifest";
import { allocateParkingPath } from "../sync-operations/moves";
import type { FilePolicy } from "../persistence/settings";
import type { DocumentId, RelativePath } from "../persistence/state";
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

type DestinationCheck = Destination | { collision: RelativePath };

export async function resolveDestination(
    fs: FileSystemOperations,
    paths: Readonly<FileManifestEntries>,
    id: DocumentId,
    wanted: RelativePath,
    parking?: Pick<FilePolicy, "isIgnored">
): Promise<Destination> {
    // Parking must avoid every planned destination, even when the disk path is free.
    const first = parking ? undefined : await checkDestination(fs, wanted);
    if (first && "path" in first) {
        return first;
    }

    const occupied = new PathIndex(first ? [first.collision] : []);

    for (const [other, path] of Object.entries(paths)) {
        if (parking || other !== id) {
            occupied.reserve(path);
        }
    }

    for (;;) {
        const candidate = parking
            ? allocateParkingPath(occupied, wanted, id, parking)
            : occupied.allocate(wanted, id);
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
            return { collision: prefix };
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
    files: Iterable<RelativePath>,
    folders: Iterable<RelativePath>
): DestinationCheck {
    for (const file of files) {
        if (pathsConflict(path, file)) {
            return { collision: file };
        }
    }

    const parents = path.split("/").slice(0, -1);
    const add: RelativePath[] = [];
    const remove: RelativePath[] = [];

    for (const folder of folders) {
        const parts = folder.split("/");

        for (const [index, part] of parts.entries()) {
            const parent = parents[index];
            if (parent === undefined || !arePathAliases(part, parent)) {
                break;
            }

            parts[index] = parent;
        }

        const aligned = parts.join("/");
        if (conflictsWithFolder(path, aligned)) {
            return { collision: aligned };
        }

        if (folder !== aligned) {
            remove.push(folder);
            add.push(aligned);
        }
    }

    return add.length ? { path, folders: { add, remove } } : { path };
}
