import {
    parseDeviceId,
    type ContentHash,
    type PublicationId,
    type DocumentId,
    type RelativePath,
    type VaultUpdateId,
    documentKeys,
    parseLocalPath
} from "../domain";
import { classifySyncError, type SyncFailure } from "../errors/errors";
import type { RecoveryWarning } from "../file-operations/recovery-bin";
import {
    FileKind,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import { inspectFile } from "../file-operations/streams";
import { FilePolicy } from "../persistence/settings";
import {
    documentIds,
    observedFile,
    requireCheckpoint,
    type DocState,
    type LocalOperation,
    type MaterializedFile,
    type PendingOperation,
    type RemoteDocMeta,
    type SyncSnapshot
} from "../persistence/state";
import type { ClientStore } from "../persistence/store";
import { SyncService, type HttpTransport } from "../services/sync-service";
import { PathIndex, getPathKey } from "../utils/portable-path";
import { matchFileIdentities } from "./local-scan";
import {
    documentExclusions,
    indexSnapshot,
    type ScanExclusions
} from "./manifest";
import { historyChanged } from "./reconcile";

const statuses = {
    untracked: "pending",
    unsupportedEntry: "blocked",
    ignoredLocal: "excluded",
    disappeared: "blocked",
    changedDuringCheck: "blocked",
    unreadable: "blocked",
    noComparison: "unverified",
    folderMove: "pending",
    ignoredPath: "excluded",
    protectedPath: "blocked",
    unconfirmedWrite: "awaitingConfirmation",
    displaceFolder: "pending",
    destinationOccupied: "blocked",
    staleCheckpoint: "pending",
    remoteDeleteLocalEdit: "conflict",
    localCreate: "pending",
    remoteDelete: "pending",
    inconsistentVersion: "conflict",
    localDeleteRemoteEdit: "conflict",
    localDelete: "pending",
    remoteCreate: "pending",
    identical: "verified",
    checkpointPending: "pending",
    diverged: "conflict",
    localRename: "pending",
    localEdit: "pending",
    remoteRename: "pending",
    remoteEdit: "pending",
    sizeLimit: "excluded",
    interruptedOperation: "pending",
    inconsistentSize: "conflict"
} as const;

export type DiagnosticStatus = (typeof statuses)[keyof typeof statuses];

type ParameterizedReason =
    | {
          code: "sizeLimit";
          side: "local" | "server";
          sizeBytes: number;
          limitBytes: number;
      }
    | { code: "interruptedOperation"; operation: LocalOperation["kind"] }
    | { code: "inconsistentSize"; localBytes: number; serverBytes: number };

export type DiagnosticReason =
    | { code: Exclude<keyof typeof statuses, ParameterizedReason["code"]> }
    | ParameterizedReason;

export type DiagnosticWarning =
    | { code: "snapshotUnavailable"; failure?: SyncFailure }
    | {
          code:
              | "historyReset"
              | "recoveryUnavailable"
              | "conflictingCopies"
              | "syncChanged";
      }
    | { code: "missingPath"; documentId: DocumentId }
    | RecoveryWarning;

export interface FileDiagnostic {
    path: RelativePath;
    status: DiagnosticStatus;
    reason: DiagnosticReason;
    serverPath?: RelativePath;
    serverVersion?: VaultUpdateId;
    checkpointVersion?: VaultUpdateId;
    localHash?: ContentHash;
    serverHash?: ContentHash;
    checkpointHash?: ContentHash;
}

export interface IntegrityReport {
    files: FileDiagnostic[];
    warnings: DiagnosticWarning[];
    checkpointHead?: VaultUpdateId;
    serverHead?: VaultUpdateId;
}

interface Local {
    path: RelativePath;
    hash?: ContentHash;
    size?: number;
    problem?: DiagnosticReason;
}

interface Inventory {
    local: Map<RelativePath, Local>;
    files: Map<RelativePath, MaterializedFile>;
    localIds: Map<string, RelativePath>;
    publications: Map<PublicationId, RelativePath>;
    protectedPaths: Set<RelativePath>;
}

interface Comparison {
    path: RelativePath;
    item: Local | undefined;
    doc: DocState | undefined;
    cached: RemoteDocMeta | undefined;
    peer: RemoteDocMeta | undefined;
    operation: PendingOperation | undefined;
}

// Use an isolated session. In particular, never clean up interrupted moves,
// replay requests, update a fingerprint, or borrow the scheduler's HTTP cache.
export async function checkIntegrity(
    store: ClientStore,
    fs: FileSystemOperations,
    transport?: HttpTransport,
    signal = new AbortController().signal,
    metadataPath?: RelativePath
): Promise<IntegrityReport> {
    const { state, files: policy } = store;
    const settings = store.settingsSnapshot();
    const report: IntegrityReport = { files: [], warnings: [] };

    if (state.headEventId !== undefined) {
        report.checkpointHead = state.headEventId;
    }

    let remote = state.remoteDocs;
    let reset = false;
    let failure: SyncFailure | undefined = undefined;

    if (settings.remoteUri && settings.token && settings.vaultName) {
        const session = new SyncService(
            parseDeviceId("diagnostics"),
            () => settings,
            transport
        );
        session.session = signal;

        try {
            await session.getConfig();

            const snapshot = await session.getVaultSnapshot(
                undefined,
                state.pendingStateTag ?? state.stateTag
            );
            if (snapshot) {
                requireCheckpoint(snapshot);
                remote = indexSnapshot(snapshot);
                report.serverHead = snapshot.headEventId;
                reset = historyChanged(state, snapshot);
            }
        } catch (error) {
            signal.throwIfAborted();
            failure = classifySyncError(error);
        }
    }

    if (report.serverHead === undefined) {
        report.warnings.push({
            code: "snapshotUnavailable",
            ...(failure && { failure })
        });
    } else if (reset) {
        report.warnings.push({ code: "historyReset" });
    }

    try {
        await fs.recovery?.list((warning) => {
            report.warnings.push(warning);
        });
    } catch {
        report.warnings.push({ code: "recoveryUnavailable" });
    }

    signal.throwIfAborted();

    const reserved = new FilePolicy(
        { ...settings, ignorePatterns: [] },
        metadataPath
    );
    const inventory = await inspectLocalFiles(fs, reserved, policy, signal);
    const index = indexFiles(state, inventory, policy, remote, reset);

    await explainDocuments(
        index,
        report,
        state,
        remote,
        fs,
        policy,
        signal,
        reset
    );

    for (const item of inventory.local.values()) {
        const reason = item.problem ?? { code: "untracked" };

        report.files.push({
            path: item.path,
            status: statuses[reason.code],
            reason,
            ...(item.hash !== undefined && { localHash: item.hash })
        });
    }

    if (report.files.some((row) => row.status === "conflict")) {
        report.warnings.push({ code: "conflictingCopies" });
    }

    if (store.state !== state || store.files !== policy) {
        report.warnings.push({ code: "syncChanged" });
    }

    signal.throwIfAborted();
    report.files.sort((left, right) => left.path.localeCompare(right.path));

    return report;
}

async function inspectLocalFiles(
    fs: FileSystemOperations,
    reserved: FilePolicy,
    policy: FilePolicy,
    signal: AbortSignal
): Promise<Inventory> {
    const listing = await fs.listFilesRecursively({
        signal,
        skip: (path) => reserved.isIgnored(path),
        unsupported: "report",
        readOnly: true
    });
    const local = new Map<RelativePath, Local>();
    const localIds = new Map<string, RelativePath>();
    const publications = new Map<PublicationId, RelativePath>();
    const files = new Map<RelativePath, MaterializedFile>();
    const protectedPaths = new Set(
        listing.blocked.map((path) => parseLocalPath(path, true))
    );

    for (const path of protectedPaths) {
        local.set(path, {
            path,
            problem: { code: "unsupportedEntry" }
        });
    }

    for (const file of listing.files) {
        signal.throwIfAborted();
        const path = parseLocalPath(file.path);
        const item: Local = { path };
        local.set(path, item);

        if (policy.isIgnored(path)) {
            item.problem = { code: "ignoredLocal" };
            protectedPaths.add(path);
            continue;
        }

        try {
            const info = file.stat ?? (await fs.stat(path));
            if (info?.kind !== FileKind.File) {
                item.problem = { code: "disappeared" };
                protectedPaths.add(path);
                continue;
            }

            if (info.localId !== undefined) {
                localIds.set(info.localId, path);
            } else if (info.publicationId !== undefined) {
                publications.set(info.publicationId, path);
            }

            if (policy.isOversized(info.size)) {
                item.problem = {
                    code: "sizeLimit",
                    side: "local",
                    sizeBytes: info.size,
                    limitBytes: policy.maxFileBytes
                };
            } else {
                const live = await inspectFile(fs, path, signal);
                const after = await fs.stat(path);
                if (
                    live &&
                    after?.kind === FileKind.File &&
                    live.size === info.size &&
                    after.size === info.size &&
                    after.localId === info.localId &&
                    after.publicationId === info.publicationId &&
                    after.fingerprint === info.fingerprint
                ) {
                    item.hash = live.hash;
                    item.size = live.size;
                    files.set(path, observedFile(path, live.hash, info));
                    continue;
                }

                item.problem = { code: "changedDuringCheck" };
            }
        } catch {
            signal.throwIfAborted();
            item.problem = { code: "unreadable" };
        }

        protectedPaths.add(path);
    }

    return { local, files, localIds, publications, protectedPaths };
}

interface FileIndex {
    ids: Set<DocumentId>;
    local: Inventory["local"];
    paths: PathIndex;
    matches: ReturnType<typeof matchFileIdentities>;
    owners: Map<string, DocumentId>;
    exclusions: ScanExclusions;
}

function indexFiles(
    state: SyncSnapshot,
    { local, files, localIds, publications, protectedPaths }: Inventory,
    policy: FilePolicy,
    remote: SyncSnapshot["remoteDocs"],
    reset: boolean
): FileIndex {
    // Use reconciliation's own identity rules without creating or committing
    // a journal. A rename must not look like an unrelated delete and upload.
    const matches = matchFileIdentities(
        state,
        {
            pathsById: localIds,
            pathsByPublication: publications,
            files,
            ignoredFiles: protectedPaths,
            isIgnored: (path) => policy.isIgnored(path)
        },
        remote,
        reset
    );
    const exclusions = documentExclusions(
        state,
        remote,
        policy,
        protectedPaths
    );
    const paths = new PathIndex(local.keys());
    const owners = new Map<string, DocumentId>();
    const ids = documentIds(state, remote);

    for (const id of [
        ...documentKeys(state.inFlight ?? {}),
        ...documentKeys(state.remoteDocs)
    ]) {
        ids.add(id);
    }

    for (const [id, path] of matches) {
        if (path !== undefined) {
            owners.set(getPathKey(path), id);
        }
    }

    return { ids, local, paths, matches, owners, exclusions };
}

async function explainDocuments(
    { ids, local, paths, matches, owners, exclusions }: FileIndex,
    report: IntegrityReport,
    state: SyncSnapshot,
    remote: SyncSnapshot["remoteDocs"],
    fs: FileSystemOperations,
    policy: FilePolicy,
    signal: AbortSignal,
    reset: boolean
): Promise<void> {
    for (const id of ids) {
        signal.throwIfAborted();

        const doc = state.docs[id];
        if (doc?.oversized) {
            // The listing reports this local file without a server identity.
            continue;
        }

        const peer = remote[id];
        const cached = state.remoteDocs[id];
        const operation = state.inFlight?.[id];
        const path =
            matches.get(id) ??
            doc?.path ??
            (operation && "path" in operation ? operation.path : undefined) ??
            doc?.basePath ??
            peer?.path ??
            state.remoteDocs[id]?.path;

        if (path === undefined) {
            report.warnings.push({ code: "missingPath", documentId: id });
            continue;
        }

        const owner = owners.get(getPathKey(path));
        const item =
            owner === undefined || owner === id ? local.get(path) : undefined;
        if (item) {
            local.delete(path);
        }

        const comparison = { path, item, doc, peer, cached, operation };
        const finding: DiagnosticReason =
            pendingReason(comparison, id, policy, exclusions) ??
            (reset || report.serverHead === undefined
                ? { code: "noComparison" }
                : ((await destinationProblem(comparison, fs, paths)) ??
                  compareCopies(comparison)));

        report.files.push(describe(comparison, finding));
    }
}

function describe(
    { path, item, doc, peer }: Comparison,
    reason: DiagnosticReason
): FileDiagnostic {
    return {
        path,
        status: statuses[reason.code],
        reason,
        ...(peer && {
            serverPath: peer.path,
            serverVersion: peer.version,
            serverHash: peer.contentHash
        }),
        ...(item?.hash !== undefined && { localHash: item.hash }),
        ...(doc?.baseVersion !== undefined && {
            checkpointVersion: doc.baseVersion
        }),
        ...(doc?.baseContent && {
            checkpointHash: doc.baseContent.hash
        })
    };
}

function pendingReason(
    { path, item, doc, peer, operation }: Comparison,
    id: DocumentId,
    policy: FilePolicy,
    exclusions: ScanExclusions
): DiagnosticReason | undefined {
    if (item?.problem) {
        return item.problem;
    }

    if (peer && policy.isOversized(peer.contentSize)) {
        return {
            code: "sizeLimit",
            side: "server",
            sizeBytes: peer.contentSize,
            limitBytes: policy.maxFileBytes
        };
    }

    if (exclusions.displaced.has(path)) {
        return { code: "folderMove" };
    }

    if (exclusions.documents.has(id)) {
        return policy.isIgnored(path) || (peer && policy.isIgnored(peer.path))
            ? { code: "ignoredPath" }
            : { code: "protectedPath" };
    }

    if (operation?.kind === "upload" || (doc?.unconfirmed?.length ?? 0) > 0) {
        return { code: "unconfirmedWrite" };
    }

    if (operation) {
        return { code: "interruptedOperation", operation: operation.kind };
    }

    return undefined;
}

async function destinationProblem(
    { path, item, peer }: Comparison,
    fs: FileSystemOperations,
    paths: PathIndex
): Promise<DiagnosticReason | undefined> {
    if (!peer || (item && peer.path === path)) {
        return undefined;
    }

    const destination = await fs.stat(peer.path).catch(() => null);

    if (destination?.kind === FileKind.Directory) {
        return { code: "displaceFolder" };
    }

    if (destination === null || paths.conflicts(peer.path)) {
        return { code: "destinationOccupied" };
    }

    return undefined;
}

function inconsistentVersion(
    doc: DocState | undefined,
    cached: RemoteDocMeta | undefined,
    peer: RemoteDocMeta
): boolean {
    if (
        doc?.baseContent?.version === peer.contentVersion &&
        doc.baseContent.hash !== peer.contentHash
    ) {
        return true;
    }

    if (
        cached?.version === peer.version &&
        (cached.path !== peer.path ||
            cached.contentVersion !== peer.contentVersion)
    ) {
        return true;
    }

    return (
        cached?.contentVersion === peer.contentVersion &&
        (cached.contentSize !== peer.contentSize ||
            cached.contentHash !== peer.contentHash)
    );
}

function compareCopies({
    path,
    item,
    doc,
    peer,
    cached
}: Comparison): DiagnosticReason {
    if (!peer) {
        if (!item) {
            return { code: "staleCheckpoint" };
        }

        if (
            doc?.baseContent &&
            (item.hash !== doc.baseContent.hash || path !== doc.basePath)
        ) {
            return { code: "remoteDeleteLocalEdit" };
        }

        return {
            code:
                doc?.baseVersion === undefined ? "localCreate" : "remoteDelete"
        };
    }

    if (inconsistentVersion(doc, cached, peer)) {
        return { code: "inconsistentVersion" };
    }

    if (!item) {
        // A path reserved for a deferred first download has no shared bytes.
        // A scanned deletion retains the shared base but no longer has a path.
        const removed =
            doc !== undefined &&
            (doc.observedHash !== undefined ||
                (doc.path === undefined && doc.baseContent !== undefined));

        if (removed && doc.baseVersion !== peer.version) {
            return { code: "localDeleteRemoteEdit" };
        }

        return { code: removed ? "localDelete" : "remoteCreate" };
    }

    if (
        item.hash === peer.contentHash &&
        item.size !== undefined &&
        item.size !== peer.contentSize
    ) {
        return {
            code: "inconsistentSize",
            localBytes: item.size,
            serverBytes: peer.contentSize
        };
    }

    if (item.hash === peer.contentHash && path === peer.path) {
        return checkpointMatches(item, peer, doc, cached)
            ? { code: "identical" }
            : { code: "checkpointPending" };
    }

    return describeChanges(item, peer, doc);
}

function checkpointMatches(
    item: Local,
    peer: RemoteDocMeta,
    doc: DocState | undefined,
    cached: RemoteDocMeta | undefined
): boolean {
    return (
        cached?.version === peer.version &&
        cached.contentHash === peer.contentHash &&
        doc?.observedHash !== undefined &&
        doc.observedHash === item.hash &&
        doc.baseContent?.hash === doc.observedHash &&
        doc.baseVersion === peer.version &&
        doc.baseContent.version === peer.contentVersion &&
        doc.path === item.path &&
        doc.basePath === item.path
    );
}

function describeChanges(
    item: Local,
    peer: RemoteDocMeta,
    doc: DocState | undefined
): DiagnosticReason {
    const localChanged =
        !doc?.baseContent ||
        item.hash !== doc.baseContent.hash ||
        item.path !== doc.basePath;
    const remoteChanged = doc?.baseVersion !== peer.version;

    if (localChanged && remoteChanged) {
        return { code: "diverged" };
    }

    if (localChanged) {
        return {
            code: item.path !== doc.basePath ? "localRename" : "localEdit"
        };
    }

    return { code: item.path !== peer.path ? "remoteRename" : "remoteEdit" };
}
