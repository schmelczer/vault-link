import { v4 as uuid } from "uuid";
import {
    FileKind,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import type { DocumentId, RelativePath, SyncState } from "../persistence/store";
import type { FileManifestEntries } from "../types/file-manifest-entries";
import { toHashedSnapshot, type HashedSnapshot } from "../snapshot";
import { EMPTY_HASH, hash } from "../utils/hash";
import {
    arePathAliases,
    findPathWithSameSpelling,
    isInternalPath
} from "../utils/portable-path";
import { isDirectoryIgnored, parentDirectoryPaths } from "./manifest";

export enum LocalEventType {
    Move = "move",
    Create = "create",
    Delete = "delete"
}

export type LocalEvent = { changeId: string } & (
    | {
          type: LocalEventType.Move;
          oldPath: RelativePath;
          relativePath: RelativePath;
      }
    | {
          type: LocalEventType.Create;
          path: RelativePath;
          documentId?: DocumentId;
      }
    | { type: LocalEventType.Delete; path: RelativePath }
);

export interface FileObservationPolicy {
    isIgnored: (path: RelativePath) => boolean;
    isOversized: (size: number) => boolean;
}

export interface DiskInventory {
    readonly directories: readonly RelativePath[];
    readonly present: ReadonlySet<RelativePath>;
    readonly hashes: ReadonlyMap<RelativePath, string>;
    readonly ignoredFiles: ReadonlySet<RelativePath>;
    readonly snapshots: ReadonlyMap<RelativePath, HashedSnapshot>;
}

export interface ScanResult {
    state: SyncState;
    ignoredFiles: Set<RelativePath>;
    snapshots: Map<RelativePath, HashedSnapshot>;
    consumedEventIds: Set<string>;
}

export function findUntrackedRemoteDocument(
    state: Readonly<SyncState>,
    path: RelativePath,
    initialEntries?: FileManifestEntries
): DocumentId | undefined {
    const canonicalPath = path.normalize("NFC");
    return Object.entries(initialEntries ?? {}).find(
        ([id, remotePath]) =>
            state.docs[id]?.path === undefined &&
            arePathAliases(remotePath, canonicalPath)
    )?.[0];
}

/** Bind and apply one raw host event at scan time without touching disk. */
export function applyLocalEvent(
    state: Readonly<SyncState>,
    event: LocalEvent,
    isIgnored: (path: RelativePath) => boolean,
    createId: () => DocumentId = uuid,
    initialEntries?: FileManifestEntries
): SyncState {
    const next: SyncState = structuredClone(state);
    if (event.type === LocalEventType.Create) {
        const occupied = Object.values(next.docs).some(
            (doc) => doc.path === event.path
        );
        if (!isIgnored(event.path) && !occupied) {
            const id =
                findUntrackedRemoteDocument(next, event.path, initialEntries) ??
                event.documentId ??
                createId();
            const doc = (next.docs[id] ??= {});
            doc.path = event.path;
            doc.observedHash ??= "";
        }

        return next;
    }

    const from =
        event.type === LocalEventType.Move ? event.oldPath : event.path;
    const matches: [DocumentId, RelativePath][] = [];
    for (const [id, doc] of Object.entries(next.docs)) {
        if (
            doc.observedHash !== undefined &&
            doc.path !== undefined &&
            (doc.path === from || doc.path.startsWith(from + "/"))
        ) {
            matches.push([id, doc.path]);
        }
    }

    for (const [id, path] of matches) {
        const doc = next.docs[id];
        if (!doc) {
            continue;
        }

        if (event.type === LocalEventType.Delete) {
            delete doc.path;
            delete doc.observedHash;
        } else {
            const to = event.relativePath + path.slice(from.length);
            for (const [otherId, otherDoc] of Object.entries(next.docs)) {
                if (otherId !== id && otherDoc.path === to) {
                    delete otherDoc.path;
                    delete otherDoc.observedHash;
                }
            }

            doc.path = to;
        }
    }

    return next;
}

/** Reconstruct identities and hashes from a full disk inventory. */
export function reconstructLocalFiles(
    state: Readonly<SyncState>,
    inventory: DiskInventory,
    isIgnored: (path: RelativePath) => boolean,
    createId: () => DocumentId = uuid,
    initialEntries?: FileManifestEntries
): SyncState {
    const next: SyncState = structuredClone(state);
    assignFileIdentities(next, inventory, isIgnored, createId, initialEntries);
    updateObservedFiles(next, inventory, createId);
    next.directories = [...inventory.directories];
    return next;
}

/**
 * Observes disk using an in-memory stat-fingerprint cache to skip re-reading
 * unchanged files, plus a targeted path-only fast-path for routine content edits.
 */
export class LocalScanner {
    private readonly statCache = new Map<
        RelativePath,
        { fingerprint: string; hash: string }
    >();

    public constructor(
        private readonly fs: Pick<
            FileSystemOperations,
            "listFilesRecursively" | "stat" | "read"
        >,
        private readonly policy: FileObservationPolicy,
        private readonly createId: () => DocumentId = uuid
    ) {}

    public invalidateAll(): void {
        this.statCache.clear();
    }

    public invalidatePath(path: RelativePath): void {
        this.statCache.delete(path);
    }

    public recordWrittenFile(
        path: RelativePath,
        fingerprint: string | undefined,
        digest: string
    ): void {
        if (fingerprint !== undefined) {
            this.statCache.set(path, { fingerprint, hash: digest });
        } else {
            this.statCache.delete(path);
        }
    }

    public async scanFull(
        baseState: Readonly<SyncState>,
        initialEntries?: FileManifestEntries
    ): Promise<ScanResult> {
        let identities: SyncState = structuredClone(baseState);
        const consumedEventIds = new Set<string>();
        for (const event of baseState.pendingEvents ?? []) {
            identities = applyLocalEvent(
                identities,
                event,
                (path) => this.policy.isIgnored(path),
                this.createId,
                initialEntries
            );
            consumedEventIds.add(event.changeId);
        }

        const inventory = await this.observeDiskInventory(identities);
        const observed = reconstructLocalFiles(
            identities,
            inventory,
            (path) => this.policy.isIgnored(path),
            this.createId,
            initialEntries
        );
        return {
            state: observed,
            ignoredFiles: new Set(inventory.ignoredFiles),
            snapshots: new Map(inventory.snapshots),
            consumedEventIds
        };
    }

    /**
     * Fast-path observation for routine editor saves: inspects ONLY `dirtyPaths`
     * without walking the vault. Returns `undefined` to escalate to `scanFull`
     * if any path is unknown, missing, ignored, oversized, or needs recovery.
     */
    public async scanTargeted(
        baseState: Readonly<SyncState>,
        dirtyPaths: ReadonlySet<RelativePath>,
        currentIgnoredFiles: ReadonlySet<RelativePath>
    ): Promise<ScanResult | undefined> {
        if ((baseState.pendingEvents?.length ?? 0) > 0) {
            return undefined;
        }

        const next: SyncState = structuredClone(baseState);
        const pathToId = new Map<RelativePath, DocumentId>();
        for (const [id, doc] of Object.entries(next.docs)) {
            if (doc.path !== undefined && doc.observedHash !== undefined) {
                pathToId.set(doc.path, id);
            }
        }

        const snapshots = new Map<RelativePath, HashedSnapshot>();
        for (const path of dirtyPaths) {
            const id = pathToId.get(path);
            if (this.policy.isIgnored(path)) {
                if (id !== undefined) {
                    return undefined;
                }

                continue;
            }

            if (id === undefined || currentIgnoredFiles.has(path)) {
                return undefined;
            }

            const doc = next.docs[id];
            if (
                !doc ||
                doc.pendingMerge !== undefined ||
                doc.recoveryHash !== undefined
            ) {
                return undefined;
            }

            const info = await this.fs.stat(path);
            if (
                info?.kind !== FileKind.File ||
                this.policy.isOversized(info.size)
            ) {
                return undefined;
            }

            const snapshot = await this.fs.read(path);
            if (
                snapshot === undefined ||
                this.policy.isOversized(snapshot.content.length)
            ) {
                return undefined;
            }

            const hashed = await toHashedSnapshot(snapshot);
            doc.observedHash = hashed.hash;
            snapshots.set(path, hashed);
            this.recordWrittenFile(path, info.fingerprint, hashed.hash);
        }

        return {
            state: next,
            ignoredFiles: new Set(currentIgnoredFiles),
            snapshots,
            consumedEventIds: new Set()
        };
    }

    private async observeDiskInventory(
        state: Readonly<SyncState>
    ): Promise<DiskInventory> {
        const knownPaths: RelativePath[] = [];
        const knownHashByPath = new Map<RelativePath, string>();
        const baseHashByPath = new Map<RelativePath, string>();
        for (const doc of Object.values(state.docs)) {
            if (doc.path !== undefined) {
                knownPaths.push(doc.path);
                if (doc.observedHash !== undefined && doc.observedHash !== "") {
                    knownHashByPath.set(doc.path, doc.observedHash);
                }

                if (doc.baseContent !== undefined) {
                    baseHashByPath.set(doc.path, doc.baseContent.hash);
                }
            }
        }

        const reportedDirectories: string[] = [];
        const reported = await this.fs.listFilesRecursively("", (path) =>
            reportedDirectories.push(path)
        );
        const nonempty = parentDirectoryPaths([
            ...reported,
            ...reportedDirectories
        ]);
        const knownDirs = new Set(state.remoteManifest.directories ?? []);
        const directories = new Set<string>();
        const reportedDirNames = new Set(reportedDirectories);
        for (const path of reportedDirectories) {
            if (
                isDirectoryIgnored(path, (candidate) =>
                    this.policy.isIgnored(candidate)
                ) ||
                isInternalPath(path)
            ) {
                continue;
            }

            const canonical = path.normalize("NFC");
            // A folder containing only excluded descendants must not be published as empty.
            if (
                nonempty.has(path) &&
                !knownDirs.has(path) &&
                !knownDirs.has(canonical)
            ) {
                continue;
            }

            const accessible =
                canonical !== path &&
                !reportedDirNames.has(canonical) &&
                (await this.fs.stat(canonical)) !== undefined;
            directories.add(accessible ? canonical : path);
        }

        const paths = await this.listAccessiblePaths(knownPaths, reported);
        const present = new Set(paths);
        for (const cachedPath of this.statCache.keys()) {
            if (!present.has(cachedPath)) {
                this.statCache.delete(cachedPath);
            }
        }

        const hashes = new Map<RelativePath, string>();
        const ignoredFiles = new Set<RelativePath>();
        const snapshots = new Map<RelativePath, HashedSnapshot>();

        for (const path of paths) {
            if (this.policy.isIgnored(path)) {
                ignoredFiles.add(path);
                this.statCache.delete(path);
                continue;
            }

            const info = await this.fs.stat(path);
            if (info?.kind !== FileKind.File) {
                throw new Error(`File changed during scan: ${path}`);
            }

            if (this.policy.isOversized(info.size)) {
                ignoredFiles.add(path);
                this.statCache.delete(path);
                continue;
            }

            const cached =
                info.fingerprint !== undefined
                    ? this.statCache.get(path)
                    : undefined;
            if (
                cached !== undefined &&
                cached.fingerprint === info.fingerprint &&
                knownHashByPath.get(path) === cached.hash
            ) {
                hashes.set(path, cached.hash);
                continue;
            }

            const snapshot = await this.fs.read(path);
            if (snapshot === undefined) {
                throw new Error(`File changed during scan: ${path}`);
            }

            if (this.policy.isOversized(snapshot.content.length)) {
                ignoredFiles.add(path);
                this.statCache.delete(path);
                continue;
            }

            const owned = new Uint8Array(snapshot.content);
            const digest = await hash(owned);
            hashes.set(path, digest);
            this.recordWrittenFile(path, info.fingerprint, digest);
            // Retain bytes only for dirty/new files so uploads avoid a second read.
            if (baseHashByPath.get(path) !== digest) {
                snapshots.set(path, {
                    content: owned,
                    cursors: snapshot.cursors,
                    hash: digest
                });
            }
        }

        return {
            present,
            hashes,
            ignoredFiles,
            snapshots,
            directories: [
                ...new Set([
                    ...directories,
                    ...parentDirectoryPaths(directories)
                ])
            ]
        };
    }

    // Keep a known, accessible Unicode spelling when disk reports an alias.
    private async listAccessiblePaths(
        knownPaths: readonly RelativePath[],
        allPaths: readonly RelativePath[]
    ): Promise<RelativePath[]> {
        const paths: RelativePath[] = [];
        const reported = allPaths.filter((path) => !isInternalPath(path));
        const reportedPaths = new Set(reported);
        for (const path of reported) {
            const alias = findPathWithSameSpelling(knownPaths, path);
            const canKeepAlias =
                alias !== undefined &&
                !reportedPaths.has(alias) &&
                (await this.fs.stat(alias)) !== undefined;
            paths.push(canKeepAlias ? alias : path);
        }

        return paths;
    }
}

// Infer a move only when both its missing identity and new hash match uniquely.
function assignFileIdentities(
    next: SyncState,
    { present, hashes }: DiskInventory,
    isIgnored: (path: RelativePath) => boolean,
    createId: () => DocumentId,
    initialEntries?: FileManifestEntries
): void {
    const missing = new Set<DocumentId>();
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
        }
    }

    const unknown = [...hashes.entries()].filter(
        ([path]) => !knownPaths.has(path)
    );

    for (const [path, digest] of unknown) {
        const matches = [...missing].filter(
            (id) => next.docs[id]?.observedHash === digest
        );
        const matchingPaths = unknown.filter(
            ([, otherHash]) => otherHash === digest
        );
        let id: DocumentId | undefined = undefined;
        const [onlyMatch] = matches;
        if (
            digest !== EMPTY_HASH &&
            matches.length === 1 &&
            onlyMatch !== undefined &&
            matchingPaths.length === 1
        ) {
            id = onlyMatch;
            missing.delete(id);
        } else {
            id = findUntrackedRemoteDocument(next, path, initialEntries);
        }

        id ??= createId();
        const doc = (next.docs[id] ??= {});
        doc.path = path;
        doc.observedHash ??= "";
    }

    for (const id of missing) {
        const doc = next.docs[id];
        if (doc) {
            delete doc.path;
            delete doc.observedHash;
        }
    }
}

function updateObservedFiles(
    next: SyncState,
    { hashes }: DiskInventory,
    createId: () => DocumentId
): void {
    for (const [id, doc] of Object.entries(next.docs)) {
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
            }

            delete doc.pendingMerge;
        }

        if (doc.recoveryHash !== undefined && doc.recoveryHash !== digest) {
            const recoveredId = createId();
            next.docs[recoveredId] = { path, observedHash: digest };
            const remotePath = next.remoteManifest.entries[id];
            if (remotePath === undefined) {
                delete doc.path;
                delete doc.observedHash;
            } else {
                // Keep restored content unmaterialized; the edited file now has its own ID.
                doc.path = remotePath;
                delete doc.observedHash;
            }

            delete doc.recoveryHash;
        } else {
            doc.observedHash = digest;
        }
    }
}
