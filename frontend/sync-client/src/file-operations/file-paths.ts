import { posix } from "path";
import { FileKind, type FileSystemOperations } from "./filesystem-operations";
import type { DocumentId, RelativePath, SyncState } from "../persistence/store";
import { allocatePortablePath, isInternalPath } from "../utils/portable-path";

export async function allocateFreePath(
    fs: FileSystemOperations,
    target: Readonly<SyncState>,
    id: DocumentId,
    wanted: RelativePath
): Promise<RelativePath> {
    const occupied: RelativePath[] = [];
    for (const [other, doc] of Object.entries(target.docs)) {
        if (other !== id && doc.path !== undefined) {
            occupied.push(doc.path);
        }
    }

    for (;;) {
        const candidate = allocatePortablePath(wanted, id, occupied);
        const collision = await findCollision(fs, candidate);
        if (collision === undefined || collision === "") {
            return candidate;
        }

        occupied.push(collision);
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

export async function resolveDestination(
    fs: FileSystemOperations,
    target: Readonly<SyncState>,
    id: DocumentId,
    path: RelativePath
): Promise<RelativePath> {
    return (await findCollision(fs, path)) === undefined
        ? path
        : allocateFreePath(fs, target, id, path);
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
