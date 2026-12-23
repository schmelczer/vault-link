import { EMPTY_HASH } from "../consts";
import {
    FileKind,
    type FileStat,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import type { FilePolicy } from "../persistence/settings";
import { SyncChanges } from "../persistence/changes";
import {
    withoutFile,
    type DocState,
    type DocumentId,
    type RelativePath,
    type SyncSnapshot
} from "../persistence/state";
import { inspectFile } from "../file-operations/streams";
import { getPathKey, isInternalPath } from "../utils/portable-path";

interface FileObservation {
    hash: string;
    fingerprint: string | undefined;
}

/**
 * Walks the vault and updates `SyncState` using persisted `DocState.fingerprint`
 * values to skip reading/hashing unchanged files across scans and restarts.
 */
export async function scanLocal(
    fs: Pick<
        FileSystemOperations,
        "listFilesRecursively" | "stat" | "read" | "streams"
    >,
    policy: Pick<FilePolicy, "isIgnored" | "isOversized">,
    baseState: SyncSnapshot,
    dirtyPaths?: ReadonlySet<RelativePath>,
    initialRemote?: SyncSnapshot["remoteDocs"],
    createId: () => DocumentId = () => crypto.randomUUID()
): Promise<{
    changes: SyncChanges;
    ignoredFiles: Set<RelativePath>;
}> {
    const changes = new SyncChanges(baseState, initialRemote !== undefined);
    const next = changes.state;
    const observedStats = new Map<string, FileStat>();
    const blocked = new Set<string>();

    const isBlocked = (path: string): boolean => {
        if (!blocked.size) {
            return false;
        }

        let prefix = getPathKey(path);

        for (;;) {
            if (blocked.has(prefix)) {
                return true;
            }

            const slash = prefix.lastIndexOf("/");
            if (slash < 0) {
                return false;
            }

            prefix = prefix.slice(0, slash);
        }
    };

    const isIgnored = (path: RelativePath): boolean =>
        policy.isIgnored(path) || isBlocked(path);

    const knownByPath = new Map<RelativePath, FileObservation>();

    for (const [id, doc] of Object.entries(next.docs)) {
        if (
            doc.path !== undefined &&
            doc.observedHash !== undefined &&
            next.inFlight?.[id]?.kind !== "write"
        ) {
            knownByPath.set(doc.path, {
                hash: doc.observedHash,
                fingerprint: doc.fingerprint
            });
        }
    }

    const ignoredFiles = new Set<RelativePath>();

    const reportedFiles = await fs.listFilesRecursively(
        "",
        (path) => {
            if (isInternalPath(path)) {
                return true;
            }

            if (!isIgnored(path)) {
                return false;
            }

            ignoredFiles.add(path);
            return true;
        },
        (path, info) => {
            if (info) {
                observedStats.set(path, info);
            } else {
                blocked.add(getPathKey(path));
                ignoredFiles.add(path);
            }
        }
    );

    const present = new Set<RelativePath>();
    const files = new Map<RelativePath, FileObservation>();
    const pathsById = new Map<string, RelativePath>();
    const idsByPath = new Map<RelativePath, string>();

    for (const path of reportedFiles) {
        if (isInternalPath(path)) {
            continue;
        }

        present.add(path);

        if (isIgnored(path)) {
            ignoredFiles.add(path);
            continue;
        }

        // Capture stat BEFORE read so concurrent modifications can only cause safe misses.
        const info = observedStats.get(path) ?? (await fs.stat(path));
        if (info?.kind !== FileKind.File) {
            throw new Error(`File changed during scan: ${path}`);
        }

        if (policy.isOversized(info.size)) {
            ignoredFiles.add(path);
            continue;
        }

        if (info.localId !== undefined) {
            pathsById.set(info.localId, path);
            idsByPath.set(path, info.localId);
        }

        const known = knownByPath.get(path);

        if (
            !(dirtyPaths?.has(path) ?? false) &&
            info.fingerprint !== undefined &&
            known?.fingerprint === info.fingerprint
        ) {
            files.set(path, known);
            continue;
        }

        const snapshot = await inspectFile(fs, path);
        if (snapshot === undefined) {
            throw new Error(`File changed during scan: ${path}`);
        }

        if (policy.isOversized(snapshot.size)) {
            ignoredFiles.add(path);
            continue;
        }

        files.set(path, {
            hash: snapshot.hash,
            fingerprint: info.fingerprint
        });
    }

    // Place known files first. This also handles swaps and re-use of a vacated name.
    const claimed = new Set<RelativePath>();

    for (const [id, doc] of Object.entries(next.docs)) {
        const path =
            doc.localId === undefined ? undefined : pathsById.get(doc.localId);

        if (
            path !== undefined &&
            doc.observedHash !== undefined &&
            !isIgnored(doc.path)
        ) {
            if (doc.path !== path) {
                changes.setDoc(id, { ...doc, path });
            }

            claimed.add(path);
        }
    }

    for (const [id, doc] of Object.entries(next.docs)) {
        if (
            doc.path !== undefined &&
            claimed.has(doc.path) &&
            idsByPath.get(doc.path) !== doc.localId
        ) {
            changes.setDoc(id, withoutFile(doc));
        }
    }

    assignFileIdentities(
        changes,
        present,
        files,
        isIgnored,
        createId,
        initialRemote
    );

    for (const [id, doc] of Object.entries(next.docs)) {
        const operation = next.inFlight?.[id];
        const { path } = doc;

        if (operation?.kind === "delete" || operation?.kind === "write") {
            if (
                path === undefined ||
                (!isIgnored(path) && !ignoredFiles.has(path))
            ) {
                changes.setOperation(id, undefined);
            }
        }

        if (path === undefined) {
            continue;
        }

        const file = files.get(path);
        if (file === undefined) {
            continue;
        }

        const { hash: observedHash, fingerprint } = file;
        const localId = idsByPath.get(path) ?? doc.localId;
        const recovered =
            operation?.kind === "write" &&
            operation.resultHash === observedHash;

        if (
            !recovered &&
            doc.observedHash === observedHash &&
            doc.fingerprint === fingerprint &&
            doc.localId === localId
        ) {
            continue;
        }

        const observed: DocState = {
            ...withoutFile(doc),
            path,
            observedHash,
            ...(localId !== undefined && { localId }),
            ...(fingerprint !== undefined && { fingerprint })
        };

        if (recovered) {
            observed.baseContent = operation.base;
            observed.baseVersion = operation.baseVersion;

            if (operation.basePath !== undefined) {
                observed.basePath = operation.basePath;
            }

            delete observed.discardedBranchHash;
        }

        changes.setDoc(id, observed);
    }

    return { changes, ignoredFiles };
}

// Infer a move only when both its missing identity and new hash match uniquely.
function assignFileIdentities(
    changes: SyncChanges,
    unclaimed: Set<RelativePath>,
    files: ReadonlyMap<RelativePath, FileObservation>,
    isIgnored: (path: RelativePath) => boolean,
    createId: () => DocumentId,
    initialRemote?: SyncSnapshot["remoteDocs"]
): void {
    const next = changes.state;
    const missing = new Map<DocumentId, DocState>();
    const missingByHash = new Map<string, DocumentId | undefined>();
    const initialByPath = new Map<string, DocumentId>();

    for (const [id, { path }] of Object.entries(initialRemote ?? {})) {
        initialByPath.set(getPathKey(path), id);
    }

    for (const [id, doc] of Object.entries(next.docs)) {
        if (doc.path === undefined) {
            continue;
        }

        if (unclaimed.delete(doc.path)) {
            continue;
        }

        if (doc.observedHash !== undefined && !isIgnored(doc.path)) {
            missing.set(id, doc);

            if (doc.localId !== undefined) {
                continue;
            }

            // More than one missing document makes this hash ambiguous.
            const digest = doc.observedHash;

            missingByHash.set(
                digest,
                missingByHash.has(digest) ? undefined : id
            );
        }
    }

    const unknownHashCount = new Map<string, number>();

    // The remaining paths can include ignored or oversized files without a digest.
    for (const path of unclaimed) {
        const digest = files.get(path)?.hash;
        if (digest !== undefined && missingByHash.has(digest)) {
            unknownHashCount.set(
                digest,
                (unknownHashCount.get(digest) ?? 0) + 1
            );
        }
    }

    for (const path of unclaimed) {
        const digest = files.get(path)?.hash;
        if (digest === undefined) {
            continue;
        }

        const match = missingByHash.get(digest);
        let id: DocumentId | undefined = undefined;

        if (
            digest !== EMPTY_HASH &&
            match !== undefined &&
            unknownHashCount.get(digest) === 1
        ) {
            id = match;
            missing.delete(id);
        } else {
            const initialId = initialByPath.get(getPathKey(path));

            if (
                initialId !== undefined &&
                next.docs[initialId]?.path === undefined
            ) {
                id = initialId;
            }
        }

        id ??= createId();
        changes.setDoc(id, { ...next.docs[id], path });
    }

    for (const [id, doc] of missing) {
        changes.setDoc(id, withoutFile(doc));
    }
}
