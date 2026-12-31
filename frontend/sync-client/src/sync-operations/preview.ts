import {
    parseDeviceId,
    type PathInput,
    parseRelativePath,
    type RelativePath,
    documentEntries,
    parseDocumentId,
    type DocumentId
} from "../domain";
import { FileKind } from "../file-operations/filesystem-operations";
import { MERGE_LIMIT } from "../consts";
import { SyncError } from "../errors/errors";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { createEmptySyncState, requireCheckpoint } from "../persistence/state";
import {
    FilePolicy,
    resolveSettings,
    type SyncSettings
} from "../persistence/settings";
import { SyncService, type HttpTransport } from "../services/sync-service";
import { isFileTypeMergeable, tryDecodeText } from "../utils/content-utils";
import { isValidVaultName } from "../utils/is-valid-vault-name";
import {
    getPathKey,
    isPortableSegment,
    normalizePath
} from "../utils/portable-path";
import { matchRemotePaths, visitLocalFiles } from "./local-scan";
import {
    documentExclusions,
    indexSnapshot,
    reconcileManifest
} from "./manifest";

type PreviewFiles = Pick<
    FileSystemOperations,
    "listFilesRecursively" | "stat" | "read"
>;

export type PreviewOutcome =
    | "upload"
    | "download"
    | "merge"
    | "conflict"
    | "possibleConflict"
    | "unchanged";

export type FirstSyncPreview = Readonly<
    Record<PreviewOutcome, readonly RelativePath[]> & {
        blocked?: readonly RelativePath[];
        renames?: ReadonlyMap<RelativePath, RelativePath>;
    }
>;

// Use a standalone HTTP session. A preview cannot bind a workspace, publish
// changes, alter connection settings or invalidate the running client's cache.
export async function previewFirstSync({
    fs,
    settings: draft,
    metadataPath,
    transport,
    signal = new AbortController().signal
}: {
    fs?: PreviewFiles;
    settings: SyncSettings;
    metadataPath?: PathInput;
    transport?: HttpTransport;
    signal?: AbortSignal;
}): Promise<FirstSyncPreview> {
    const settings = resolveSettings(draft);
    if (!isValidVaultName(settings.vaultName)) {
        throw SyncError.settings("Enter a valid vault name.");
    }

    if (!settings.token.trim()) {
        throw SyncError.authentication("Enter an access token.");
    }

    const service = new SyncService(
        parseDeviceId("preview"),
        () => settings,
        transport
    );
    service.session = signal;
    const { mergeableFileExtensions } = await service.getConfig();
    const snapshot = await service.getVaultSnapshot();
    if (!snapshot) {
        throw SyncError.protocol(
            "The server did not return a vault snapshot.",
            "automatic"
        );
    }

    const checkpoint = requireCheckpoint(snapshot);
    const remoteDocs = indexSnapshot(snapshot);
    const remoteIds = new Map(
        snapshot.documents.map((doc) => [getPathKey(doc.path), doc.documentId])
    );
    const policy = new FilePolicy(settings, metadataPath);
    const state = createEmptySyncState("");
    const sizes = new Map<RelativePath, number>();
    let ignoredFiles = new Set<RelativePath>();

    if (fs) {
        const candidates = new Map<RelativePath, number>();
        const scan = await visitLocalFiles(
            fs,
            policy,
            { signal, readOnly: true },
            (path, info) => {
                candidates.set(path, info.size);
            }
        );

        // The preview has no hashes for unscanned content. Treat ambiguous
        // spellings as separate files until sync can prove a unique match.
        const matches = matchRemotePaths(
            candidates.keys(),
            remoteIds,
            remoteDocs
        );
        for (const [path, size] of candidates) {
            const id =
                matches.get(path) ?? parseDocumentId(crypto.randomUUID());
            state.docs[id] = { path };
            sizes.set(path, size);
        }

        ({ ignoredFiles } = scan);
    }

    signal.throwIfAborted();
    const {
        documents: excluded,
        displaced,
        blockedDownloads
    } = documentExclusions(state, remoteDocs, policy, ignoredFiles);
    const paths = reconcileManifest(state, {
        ...checkpoint,
        remoteDocs,
        excluded,
        displaced,
        ignoredFiles
    });
    const renames = new Map<RelativePath, RelativePath>();
    const groups: Record<PreviewOutcome, RelativePath[]> = {
        upload: [],
        download: [],
        merge: [],
        conflict: [],
        possibleConflict: [],
        unchanged: []
    };

    async function compareFiles(
        disk: PreviewFiles,
        id: DocumentId,
        path: RelativePath,
        local: RelativePath,
        remote: (typeof remoteDocs)[DocumentId]
    ): Promise<void> {
        const size = sizes.get(local);
        if (
            size === undefined ||
            size > MERGE_LIMIT ||
            remote.contentSize > MERGE_LIMIT
        ) {
            const group =
                size === remote.contentSize ? "possibleConflict" : "conflict";
            groups[group].push(path);
            return;
        }

        const file = await disk.read(local);
        if (file?.content.length !== size) {
            throw SyncError.localChange(local);
        }

        const bytes = await service.getDocumentVersionContent(
            {
                documentId: id,
                vaultUpdateId: remote.contentVersion,
                stateTag: checkpoint.stateTag,
                contentSize: remote.contentSize,
                contentHash: remote.contentHash
            },
            { limit: MERGE_LIMIT }
        );

        if (
            size === bytes.length &&
            bytes.every((byte, index) => byte === file.content[index])
        ) {
            (local === path ? groups.unchanged : groups.conflict).push(path);
        } else if (
            isFileTypeMergeable(path, mergeableFileExtensions) &&
            tryDecodeText(file.content) !== undefined &&
            tryDecodeText(bytes) !== undefined
        ) {
            groups.merge.push(path);
        } else {
            groups.conflict.push(path);
        }
    }

    for (const [id, destination] of documentEntries(paths)) {
        signal.throwIfAborted();

        if (excluded.has(id)) {
            continue;
        }

        const path = parseRelativePath(destination);
        const local = state.docs[id]?.path;
        const remote = remoteDocs[id];

        if (local === undefined || !fs) {
            const blocked =
                fs && (await fs.stat(path))?.kind === FileKind.Directory;
            (blocked === true ? groups.conflict : groups.download).push(path);
            continue;
        }

        if (!remote) {
            // A file/folder collision or a second alias needs a distinct path.
            if (path === local) {
                groups.upload.push(local);
            } else {
                groups.conflict.push(local);
                if (
                    local !== normalizePath(local) ||
                    !local.split("/").every(isPortableSegment)
                ) {
                    renames.set(local, path);
                }
            }

            continue;
        }

        await compareFiles(fs, id, path, local, remote);
    }

    for (const files of Object.values(groups)) {
        files.sort();
    }

    return {
        ...groups,
        ...(blockedDownloads && { blocked: [...blockedDownloads].sort() }),
        ...(renames.size && { renames })
    };
}
