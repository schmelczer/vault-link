import { v4 as uuid } from "uuid";
import {
    FileKind,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import type {
    ClientStore,
    DocumentId,
    RelativePath,
    SyncState
} from "../persistence/store";
import { EMPTY_HASH, hash } from "../utils/content-utils";
import {
    arePathAliases,
    isInternalPath,
    normalizePath
} from "../utils/portable-path";
import type { FileManifestEntries } from "./manifest";

/**
 * Walks the vault and updates `SyncState` using persisted `DocState.fingerprint`
 * values to skip reading/hashing unchanged files across scans and restarts.
 */
export async function scanLocal(
    fs: Pick<FileSystemOperations, "listFilesRecursively" | "stat" | "read">,
    policy: Pick<ClientStore, "isIgnored" | "isOversized">,
    baseState: Readonly<SyncState>,
    dirtyPaths?: ReadonlySet<RelativePath>,
    initialEntries?: FileManifestEntries,
    createId: () => DocumentId = uuid
): Promise<{ state: SyncState; ignoredFiles: Set<RelativePath> }> {
    const next: SyncState = structuredClone(baseState);
    const isIgnored = (path: RelativePath): boolean => policy.isIgnored(path);

    const knownByPath = new Map<
        RelativePath,
        { observedHash: string; fingerprint: string | undefined }
    >();
    for (const doc of Object.values(next.docs)) {
        if (
            doc.path !== undefined &&
            doc.observedHash !== undefined &&
            doc.observedHash !== "" &&
            doc.pendingMerge === undefined
        ) {
            knownByPath.set(doc.path, {
                observedHash: doc.observedHash,
                fingerprint: doc.fingerprint
            });
        }
    }

    const ignoredFiles = new Set<RelativePath>();
    const reportedFiles = await fs.listFilesRecursively("", (path) => {
        if (isInternalPath(path)) return true;
        if (!isIgnored(path)) return false;
        ignoredFiles.add(path);
        return true;
    });
    const present = new Set<RelativePath>();
    const hashes = new Map<RelativePath, string>();
    const fingerprints = new Map<RelativePath, string>();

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
        const info = await fs.stat(path);
        if (info?.kind !== FileKind.File) {
            throw new Error(`File changed during scan: ${path}`);
        }

        if (policy.isOversized(info.size)) {
            ignoredFiles.add(path);
            continue;
        }

        const known = knownByPath.get(path);
        if (
            !dirtyPaths?.has(path) &&
            info.fingerprint !== undefined &&
            known !== undefined &&
            known.fingerprint === info.fingerprint
        ) {
            hashes.set(path, known.observedHash);
            fingerprints.set(path, info.fingerprint);
            continue;
        }

        const snapshot = await fs.read(path);
        if (snapshot === undefined) {
            throw new Error(`File changed during scan: ${path}`);
        }

        if (policy.isOversized(snapshot.content.length)) {
            ignoredFiles.add(path);
            continue;
        }

        hashes.set(path, await hash(snapshot.content));
        if (info.fingerprint !== undefined) {
            fingerprints.set(path, info.fingerprint);
        }
    }

    assignFileIdentities(
        next,
        present,
        hashes,
        isIgnored,
        createId,
        initialEntries
    );

    for (const doc of Object.values(next.docs)) {
        const { path } = doc;
        if (path === undefined) {
            continue;
        }

        const digest = hashes.get(path);
        if (digest === undefined) {
            continue;
        }

        if (doc.pendingMerge) {
            if (doc.pendingMerge.resultHash === digest) {
                doc.baseContent = { ...doc.pendingMerge.base };
                if (doc.pendingMerge.baseVersion !== undefined) {
                    doc.baseVersion = doc.pendingMerge.baseVersion;
                }
            }

            delete doc.pendingMerge;
        }

        doc.observedHash = digest;
        const fingerprint = fingerprints.get(path);
        if (fingerprint !== undefined) {
            doc.fingerprint = fingerprint;
        } else {
            delete doc.fingerprint;
        }
    }

    return { state: next, ignoredFiles };
}

// Infer a move only when both its missing identity and new hash match uniquely.
function assignFileIdentities(
    next: SyncState,
    present: ReadonlySet<RelativePath>,
    hashes: ReadonlyMap<RelativePath, string>,
    isIgnored: (path: RelativePath) => boolean,
    createId: () => DocumentId,
    initialEntries?: FileManifestEntries
): void {
    const missing = new Set<DocumentId>();
    const missingByHash = new Map<string, DocumentId[]>();
    const knownPaths = new Set<RelativePath>();

    for (const [id, doc] of Object.entries(next.docs)) {
        if (doc.path === undefined) {
            continue;
        }

        knownPaths.add(doc.path);
        if (
            doc.observedHash !== undefined &&
            !isIgnored(doc.path) &&
            !present.has(doc.path)
        ) {
            missing.add(id);
            const bucket = missingByHash.get(doc.observedHash);
            if (bucket) {
                bucket.push(id);
            } else {
                missingByHash.set(doc.observedHash, [id]);
            }
        }
    }

    const unknown: [RelativePath, string][] = [];
    const unknownHashCount = new Map<string, number>();
    for (const [path, digest] of hashes) {
        if (!knownPaths.has(path)) {
            unknown.push([path, digest]);
            unknownHashCount.set(
                digest,
                (unknownHashCount.get(digest) ?? 0) + 1
            );
        }
    }

    for (const [path, digest] of unknown) {
        const matches = missingByHash.get(digest);
        const [onlyMatch] = matches ?? [];
        let id: DocumentId | undefined = undefined;
        if (
            digest !== EMPTY_HASH &&
            matches?.length === 1 &&
            onlyMatch !== undefined &&
            missing.has(onlyMatch) &&
            unknownHashCount.get(digest) === 1
        ) {
            id = onlyMatch;
            missing.delete(id);
        } else if (initialEntries !== undefined) {
            const canonicalPath = normalizePath(path);
            id = Object.entries(initialEntries).find(
                ([remoteId, remotePath]) =>
                    next.docs[remoteId]?.path === undefined &&
                    arePathAliases(remotePath, canonicalPath)
            )?.[0];
        }

        id ??= createId();
        const doc = (next.docs[id] ??= {});
        doc.path = path;
        doc.observedHash ??= "";
        delete doc.fingerprint;
    }

    for (const id of missing) {
        const doc = next.docs[id];
        if (doc) {
            delete doc.path;
            delete doc.observedHash;
            delete doc.fingerprint;
        }
    }
}
