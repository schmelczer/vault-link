import {
    FileKind,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import type { RelativePath } from "../persistence/database";
import { hash } from "../utils/hash";
import {
    findPathWithSameSpelling,
    isInternalPath
} from "../utils/portable-path";

export interface DiskInventory {
    readonly present: ReadonlySet<RelativePath>;
    readonly hashes: ReadonlyMap<RelativePath, string>;
    readonly ignoredFiles: ReadonlySet<RelativePath>;
}

export interface FileObservationPolicy {
    isIgnored: (path: RelativePath) => boolean;
    isOversized: (size: number) => boolean;
}

/** Observe a complete disk inventory without assigning identities or saving metadata. */
export async function observeDiskInventory(
    fs: Pick<
        FileSystemOperations,
        "listFilesRecursively" | "exists" | "stat" | "read"
    >,
    knownPaths: readonly RelativePath[],
    policy: FileObservationPolicy
): Promise<DiskInventory> {
    const paths = await listAccessiblePaths(fs, knownPaths);
    const hashes = new Map<RelativePath, string>();
    const ignoredFiles = new Set<RelativePath>();

    for (const path of paths) {
        if (policy.isIgnored(path)) {
            ignoredFiles.add(path);
            continue;
        }

        const info = await fs.stat(path);
        if (info?.kind !== FileKind.File) {
            throw new Error(`File changed during scan: ${path}`);
        }

        if (policy.isOversized(info.size)) {
            ignoredFiles.add(path);
            continue;
        }

        const snapshot = await fs.read(path);
        if (snapshot === undefined) {
            throw new Error(`File changed during scan: ${path}`);
        }

        if (policy.isOversized(snapshot.content.length)) {
            ignoredFiles.add(path);
        } else {
            hashes.set(path, await hash(snapshot.content));
        }
    }

    return { present: new Set(paths), hashes, ignoredFiles };
}

// Keep a known, accessible Unicode spelling when disk reports an alias.
async function listAccessiblePaths(
    fs: Pick<FileSystemOperations, "listFilesRecursively" | "exists">,
    knownPaths: readonly RelativePath[]
): Promise<RelativePath[]> {
    const paths: RelativePath[] = [];
    const reported = (await fs.listFilesRecursively()).filter(
        (path) => !isInternalPath(path)
    );
    const reportedPaths = new Set(reported);
    for (const path of reported) {
        const alias = findPathWithSameSpelling(knownPaths, path);
        const canKeepAlias =
            alias !== undefined &&
            !reportedPaths.has(alias) &&
            (await fs.exists(alias));
        paths.push(canKeepAlias ? alias : path);
    }

    return paths;
}
