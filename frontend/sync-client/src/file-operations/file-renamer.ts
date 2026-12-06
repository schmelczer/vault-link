import { FileKind } from "./filesystem-operations";
import { v4 as uuid } from "uuid";
import type { FileSystemOperations } from "./filesystem-operations";
import { posix } from "path";
import type { DocumentId, RelativePath, SyncState } from "../persistence/store";
import { allocatePortablePath, isInternalPath } from "../utils/portable-path";

interface PathCollision {
    path: RelativePath;
    kind: FileKind;
}

interface Occupant {
    id: DocumentId;
    path: RelativePath;
}

export interface RenameGuard {
    working: SyncState;
    target: SyncState;
    abortIfStale: () => void;
    beforeMutation: () => void;
    onPathTouched: (path: RelativePath) => void;
}

// Free destinations without replacing existing occupants; swaps use temporary paths.
export class FileRenamer {
    public constructor(
        private readonly fs: FileSystemOperations,
        private readonly isProtectedFile: (
            path: RelativePath,
            size: number
        ) => boolean
    ) {}

    public async ensureClearPath(
        guard: RenameGuard,
        id: DocumentId,
        path: RelativePath
    ): Promise<RelativePath> {
        for (;;) {
            const collision = await this.findCollision(path);
            if (!collision) {
                break;
            }

            const occupants = await this.findMovableOccupants(
                collision,
                guard.working,
                guard.target
            );

            if (occupants === undefined) {
                path = await this.allocateConflictPath(guard.target, id, path);
                continue;
            }

            await this.relocateOccupants(occupants, guard);

            if (collision.kind === FileKind.Directory) {
                for (const occupant of occupants) {
                    await this.removeEmptyParents(occupant.path, [
                        ...guard.target.directories,
                        collision.path
                    ]);
                }

                guard.beforeMutation();
                if (!(await this.fs.removeEmptyDirectory(collision.path))) {
                    path = await this.allocateConflictPath(
                        guard.target,
                        id,
                        path
                    );
                }
            }
        }

        guard.abortIfStale();
        await this.createParentDirectories(path);
        return path;
    }

    public async removeEmptyParents(
        path: RelativePath,
        keep: readonly string[] = []
    ): Promise<void> {
        let parent = posix.dirname(path);

        while (
            parent !== "." &&
            !isInternalPath(parent) &&
            !keep.includes(parent)
        ) {
            if (!(await this.fs.removeEmptyDirectory(parent))) {
                break;
            }

            parent = posix.dirname(parent);
        }
    }

    private async findCollision(
        path: RelativePath
    ): Promise<PathCollision | undefined> {
        const parts = path.split("/");
        for (let i = 0; i < parts.length; i++) {
            const prefix = parts.slice(0, i + 1).join("/");
            const info = await this.fs.stat(prefix);

            if (
                info &&
                (info.kind === FileKind.File || i === parts.length - 1)
            ) {
                return { path: prefix, kind: info.kind };
            }
        }
    }

    private async findMovableOccupants(
        collision: PathCollision,
        working: Readonly<SyncState>,
        target: Readonly<SyncState>
    ): Promise<Occupant[] | undefined> {
        if (
            collision.kind === FileKind.Directory &&
            (this.isProtectedFile(collision.path, 0) ||
                this.isProtectedFile(collision.path + "/", 0))
        ) {
            return undefined;
        }

        const children =
            collision.kind === FileKind.File
                ? [collision.path]
                : await this.fs.listFilesRecursively(collision.path);

        const occupants: Occupant[] = [];
        for (const child of children) {
            const occupant = Object.keys(working.docs).find((key) => {
                const doc = working.docs[key];
                return doc?.observedHash !== undefined && doc.path === child;
            });
            const info = await this.fs.stat(child);

            if (
                !info ||
                this.isProtectedFile(child, info.size) ||
                (collision.kind === FileKind.Directory &&
                    (occupant === undefined ||
                        target.docs[occupant]?.path === child))
            ) {
                return undefined;
            }

            occupants.push({ id: occupant ?? uuid(), path: child });
        }

        return occupants;
    }

    private async allocateConflictPath(
        target: Readonly<SyncState>,
        id: DocumentId,
        path: RelativePath
    ): Promise<RelativePath> {
        const occupied: RelativePath[] = [];
        for (const [other, doc] of Object.entries(target.docs)) {
            if (other !== id && doc.path !== undefined) {
                occupied.push(doc.path);
            }
        }

        const directories: string[] = [];
        const files = (
            await this.fs.listFilesRecursively("", (directory) =>
                directories.push(directory)
            )
        ).filter((diskPath) => !isInternalPath(diskPath));
        occupied.push(
            ...directories.filter(
                (directory) => !path.startsWith(directory + "/")
            )
        );

        return allocatePortablePath(path, id, [...occupied, ...files]);
    }

    private async relocateOccupants(
        occupants: Occupant[],
        guard: RenameGuard
    ): Promise<void> {
        const { working, target } = guard;
        for (const occupant of occupants) {
            const displaced = await this.allocateConflictPath(
                target,
                occupant.id,
                posix.basename(occupant.path)
            );

            guard.beforeMutation();
            const workingDoc = (working.docs[occupant.id] ??= {
                observedHash: ""
            });
            workingDoc.path = displaced;
            await this.fs.rename(occupant.path, displaced);
            guard.onPathTouched(occupant.path);
            guard.onPathTouched(displaced);

            const targetDoc = target.docs[occupant.id];
            if (!targetDoc) {
                target.docs[occupant.id] = {
                    path: displaced,
                    observedHash: ""
                };
            } else if (targetDoc.path === occupant.path) {
                targetDoc.path = displaced;
            }
        }
    }

    private async createParentDirectories(path: RelativePath): Promise<void> {
        const parent = posix.dirname(path);

        if (parent !== ".") {
            await this.fs.createDirectory(parent);
        }
    }
}
