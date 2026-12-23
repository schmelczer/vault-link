import { posix } from "path";
import { FileKind, type FileSystemOperations } from "./filesystem-operations";
import type { FileManifestEntries } from "../sync-operations/manifest";
import type { DocumentId, RelativePath } from "../persistence/state";
import { PathIndex, isInternalPath } from "../utils/portable-path";

export async function resolveDestination(
    fs: FileSystemOperations,
    paths: Readonly<FileManifestEntries>,
    id: DocumentId,
    wanted: RelativePath,
    parking = false
): Promise<RelativePath> {
    // Parking must avoid every planned destination, even when the disk path is free.
    const first = parking ? undefined : await findCollision(fs, wanted);
    if (!parking && (first === undefined || first === "")) {
        return wanted;
    }

    const occupied = new PathIndex(first === undefined ? [] : [first]);

    for (const [other, path] of Object.entries(paths)) {
        if (parking || other !== id) {
            occupied.reserve(path);
        }
    }

    for (;;) {
        const candidate = occupied.allocate(wanted, id);
        const collision = await findCollision(fs, candidate);

        if (collision === undefined || collision === "") {
            return candidate;
        }

        occupied.reserve(collision);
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

async function findCollision(
    fs: FileSystemOperations,
    path: RelativePath
): Promise<RelativePath | undefined> {
    if (fs.findPathCollision) {
        return fs.findPathCollision(path);
    }

    const parts = path.split("/");

    for (let i = 0; i < parts.length; i++) {
        const prefix = parts.slice(0, i + 1).join("/");
        const info = await fs.stat(prefix);

        if (info && (info.kind === FileKind.File || i === parts.length - 1)) {
            return prefix;
        }
    }

    return undefined;
}
