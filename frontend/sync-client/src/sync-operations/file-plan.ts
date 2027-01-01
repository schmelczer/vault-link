import { documentEntries, type DocumentId, type RelativePath } from "../domain";
import {
    documentIds,
    sharedContentHash,
    type MaterializedFile,
    type SyncSnapshot
} from "../persistence/state";
import type { DownloadTarget } from "./content";
import { chooseContent, resolvePath } from "./document-policy";
import type { FileManifestEntries, Manifest } from "./manifest";
import { PathIndex } from "../utils/portable-path";

type PathChange =
    | { kind: "delete"; id: DocumentId; file: MaterializedFile }
    | {
          kind: "move";
          id: DocumentId;
          file: MaterializedFile;
          to: RelativePath;
      };

export interface FilePlan {
    paths: FileManifestEntries;
    forks: Set<DocumentId>;
    updates: DownloadTarget[];
    pathChanges: PathChange[];
    creates: DownloadTarget[];
    transfers: number;
}

// No filesystem or journal access. Updates run at their original names,
// moves and deletions free destinations, then new files can be created.
export async function planFiles(
    state: SyncSnapshot,
    manifest: Manifest
): Promise<FilePlan> {
    const { remoteDocs, blockedIds, stateTag } = manifest;
    const { paths, forks } = await assignPaths(state, manifest);
    const updates: DownloadTarget[] = [];
    const pathChanges: PathChange[] = [];
    const creates: DownloadTarget[] = [];
    let transfers = 0;

    // Name allocation uses sorted IDs. Apply existing edits in scan order.
    for (const [id, file] of documentEntries(state.docs)) {
        if (blockedIds.has(id) || forks.has(id) || file.kind !== "present") {
            continue;
        }

        const path = paths[id];
        if (path === undefined) {
            pathChanges.push({ kind: "delete", id, file });
            continue;
        }

        if (file.path !== path) {
            pathChanges.push({ kind: "move", id, file, to: path });
        }

        const remote = remoteDocs[id];
        if (remote && file.baseContent?.version !== remote.contentVersion) {
            updates.push({ id, path, remote, stateTag });
            if (
                chooseContent(
                    file.observedHash,
                    remote.contentHash,
                    sharedContentHash(file)
                ) !== "keep"
            ) {
                transfers++;
            }
        }
    }

    for (const [id, path] of documentEntries(paths)) {
        const remote = remoteDocs[id];
        if (
            remote &&
            !blockedIds.has(id) &&
            state.docs[id]?.kind !== "present"
        ) {
            creates.push({ id, path, remote, stateTag });
        }
    }

    return {
        paths,
        forks,
        updates,
        pathChanges,
        creates,
        transfers: transfers + creates.length
    };
}

async function assignPaths(
    state: SyncSnapshot,
    {
        remoteDocs,
        blockedIds,
        blockedPaths,
        displaced,
        firstSync = false,
        stateTag
    }: Manifest
): Promise<Pick<FilePlan, "paths" | "forks">> {
    const forks = new Set<DocumentId>();
    const paths: FileManifestEntries = {};
    const occupied = new PathIndex(blockedPaths);
    const retained: [DocumentId, RelativePath][] = [];
    const local: [DocumentId, RelativePath][] = [];

    // Established document IDs provide a stable order after the first scan.
    for (const id of [...documentIds(state, remoteDocs)].sort()) {
        const doc = state.docs[id];
        const remote = remoteDocs[id];

        if (blockedIds.has(id)) {
            // Reserve both names unless the parent directory is moving.
            if (doc?.path !== undefined) {
                paths[id] = doc.path;
                if (displaced?.has(doc.path) !== true) {
                    occupied.reserve(doc.path);
                }
            }

            if (remote && remote.path !== doc?.path) {
                occupied.reserve(remote.path);
            }

            continue;
        }

        const decision = resolvePath(doc, remote);
        if (decision.kind === "fork") {
            forks.add(id);
        } else if (decision.kind === "keep") {
            const { path } = decision;
            const group = path === remote?.path ? retained : local;
            group.push([id, path]);
        }
    }

    // Server names take priority over local renames and new files.
    for (const [id, path] of retained) {
        paths[id] = occupied.allocate(path, id);
        occupied.reserve(paths[id]);
    }

    // Local IDs are random on the first pass. Use the name and snapshot
    // instead so a restart gives the same file the same conflict name.
    if (firstSync) {
        local.sort(([, left], [, right]) =>
            left < right ? -1 : left > right ? 1 : 0
        );
    }

    for (const [id, path] of local) {
        const candidate = firstSync
            ? occupied.allocateInitial(path, stateTag)
            : occupied.allocate(path, id);
        paths[id] = typeof candidate === "string" ? candidate : await candidate;
        occupied.reserve(paths[id]);
    }

    return { paths, forks };
}
