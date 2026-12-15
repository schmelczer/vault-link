import { v4 as uuid } from "uuid";
import {
    FileKind,
    type FileStat,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import type {
    ClientStore,
    DocState,
    DocumentId,
    RelativePath,
    SyncState
} from "../persistence/store";
import { EMPTY_HASH, hash } from "../utils/content-utils";
import { getPathKey, isInternalPath } from "../utils/portable-path";
import type { FileManifestEntries } from "./manifest";

interface FileObservation {
    hash: string;
    fingerprint: string | undefined;
}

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
): Promise<{
    state: SyncState;
    ignoredFiles: Set<RelativePath>;
    isBlocked: (path: string) => boolean;
}> {
    const next: SyncState = structuredClone(baseState);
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
            doc.observedHash !== "" &&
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
            known !== undefined &&
            known.fingerprint === info.fingerprint
        ) {
            files.set(path, known);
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

        files.set(path, {
            hash: await hash(snapshot.content),
            fingerprint: info.fingerprint
        });
    }

    // Place known files first. This also handles swaps and re-use of a vacated name.
    const claimed = new Set<RelativePath>();
    for (const doc of Object.values(next.docs)) {
        const path =
            doc.localId === undefined ? undefined : pathsById.get(doc.localId);
        if (
            path !== undefined &&
            doc.observedHash !== undefined &&
            doc.path !== undefined &&
            !isIgnored(doc.path)
        ) {
            doc.path = path;
            claimed.add(path);
        }
    }

    for (const doc of Object.values(next.docs)) {
        if (
            doc.path !== undefined &&
            claimed.has(doc.path) &&
            idsByPath.get(doc.path) !== doc.localId
        ) {
            delete doc.path;
            delete doc.observedHash;
            delete doc.fingerprint;
        }
    }

    assignFileIdentities(
        next,
        present,
        files,
        isIgnored,
        createId,
        initialEntries
    );

    for (const [id, doc] of Object.entries(next.docs)) {
        const operation = next.inFlight?.[id];
        const { path } = doc;
        if (operation?.kind === "delete" || operation?.kind === "write") {
            if (
                path === undefined ||
                (!isIgnored(path) && !ignoredFiles.has(path))
            ) {
                delete next.inFlight?.[id];
            }
        }

        if (path === undefined) {
            continue;
        }

        const file = files.get(path);
        if (file === undefined) {
            continue;
        }

        const { hash: digest, fingerprint } = file;
        if (operation?.kind === "write" && operation.resultHash === digest) {
            doc.baseContent = operation.base;
            doc.baseVersion = operation.baseVersion;
            if (operation.basePath !== undefined) {
                doc.basePath = operation.basePath;
            }

            delete doc.discardedBranchHash;
        }

        const localId = idsByPath.get(path);
        if (localId !== undefined) {
            doc.localId = localId;
        }

        doc.observedHash = digest;
        if (fingerprint !== undefined) {
            doc.fingerprint = fingerprint;
        } else {
            delete doc.fingerprint;
        }
    }

    return { state: next, ignoredFiles, isBlocked };
}

// Infer a move only when both its missing identity and new hash match uniquely.
function assignFileIdentities(
    next: SyncState,
    present: ReadonlySet<RelativePath>,
    files: ReadonlyMap<RelativePath, FileObservation>,
    isIgnored: (path: RelativePath) => boolean,
    createId: () => DocumentId,
    initialEntries?: FileManifestEntries
): void {
    const missing = new Map<DocumentId, DocState>();
    const missingByHash = new Map<string, DocumentId | undefined>();
    const unknown = new Map(files);
    const initialByPath = new Map(
        Object.entries(initialEntries ?? {}).map(([id, path]) => [
            getPathKey(path),
            id
        ])
    );

    for (const [id, doc] of Object.entries(next.docs)) {
        if (doc.path === undefined) {
            continue;
        }

        unknown.delete(doc.path);
        if (
            doc.observedHash !== undefined &&
            !isIgnored(doc.path) &&
            !present.has(doc.path)
        ) {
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
    for (const { hash: digest } of unknown.values()) {
        unknownHashCount.set(digest, (unknownHashCount.get(digest) ?? 0) + 1);
    }

    for (const [path, { hash: digest }] of unknown) {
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
        (next.docs[id] ??= {}).path = path;
    }

    for (const doc of missing.values()) {
        delete doc.path;
        delete doc.observedHash;
        delete doc.fingerprint;
    }
}
