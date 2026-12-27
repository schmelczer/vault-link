import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { reconcile } from "reconcile-text";
import { MERGE_LIMIT } from "../consts";
import type { FilePolicy } from "../persistence/settings";
import {
    sharedContentHash,
    type DocumentBase,
    type DocumentId,
    type DownloadedContent,
    type MaterializedFile,
    type RelativePath,
    type RemoteDocMeta
} from "../persistence/state";
import {
    inspectFile,
    type FileDigest,
    type StagedFile
} from "../file-operations/streams";
import {
    ContentLimitExceeded,
    type SyncService
} from "../services/sync-service";
import {
    tryDecodeText,
    isFileTypeMergeable,
    toHashedSnapshot,
    type HashedSnapshot
} from "../utils/content-utils";
import {
    LocalChangesDuringReconciliation,
    PermanentSyncError
} from "../errors/errors";

type LocalContent = HashedSnapshot | FileDigest;
type RemoteContent = HashedSnapshot | StagedFile;

export type PlannedContentWrite =
    | {
          kind: "replace";
          expected: LocalContent | undefined;
          replacement: RemoteContent;
      }
    | { kind: "text"; expected: HashedSnapshot; replacement: HashedSnapshot }
    | { kind: "preserve"; expected: LocalContent; replacement: RemoteContent };

interface MergeBase {
    hash: string;
    read: () => Promise<Uint8Array>;
}

export async function planContentWrite(
    local: LocalContent | undefined,
    remote: RemoteContent,
    mergeable: boolean,
    base?: MergeBase,
    discardedBranchHash?: string
): Promise<PlannedContentWrite | undefined> {
    if (!local) {
        return { kind: "replace", expected: undefined, replacement: remote };
    }

    if (local.hash === remote.hash) {
        return undefined;
    }

    // A restore invalidates version numbers but either side may still match
    // the last shared bytes.
    const sharedHash = base?.hash ?? discardedBranchHash;
    const clean = local.hash === sharedHash;

    if (remote.hash === sharedHash) {
        return undefined;
    }

    const fallback: PlannedContentWrite = {
        kind: clean ? "replace" : "preserve",
        expected: local,
        replacement: remote
    };

    if (!mergeable || !local.content || !remote.content) {
        return fallback;
    }

    const localText = mergeText(local.content);
    const remoteText = mergeText(remote.content);

    if (localText === undefined || remoteText === undefined) {
        return fallback;
    }

    if (clean) {
        return { kind: "text", expected: local, replacement: remote };
    }

    // Only concurrent text edits need a historical download.
    const original = base ? await readMergeBase(base) : "";

    if (original === undefined) {
        return fallback;
    }

    const merged = reconcile(original, localText, remoteText);
    const replacement = await toHashedSnapshot({
        content: new TextEncoder().encode(merged.text)
    });

    return replacement.hash === local.hash
        ? undefined
        : { kind: "text", expected: local, replacement };
}

export interface DownloadContext {
    fs: FileSystemOperations;
    service: Pick<SyncService, "getDocumentVersionContent" | "streamDocument">;
    mergeableFileExtensions: string[];
}

export interface DownloadTarget {
    id: DocumentId;
    path: RelativePath;
    remote: RemoteDocMeta;
    stateTag: string;
}

export async function prepareDownload(
    { fs, service, mergeableFileExtensions }: DownloadContext,
    { id, path, remote, stateTag }: DownloadTarget,
    current: (DocumentBase & MaterializedFile) | undefined,
    policy: Pick<FilePolicy, "isOversized">,
    cached?: HashedSnapshot
): Promise<{
    source: RemoteContent;
    write: PlannedContentWrite | undefined;
    content: DownloadedContent;
}> {
    const currentPath = current?.path;
    const version = {
        documentId: id,
        vaultUpdateId: remote.contentVersion,
        stateTag
    };

    // A deferred first download reserves a name without sharing any bytes.
    // A local file created there while waiting is an independent document.
    const awaitingFirstDownload =
        current?.basePath !== undefined &&
        sharedContentHash(current) === undefined;
    const mergeable =
        !awaitingFirstDownload &&
        isFileTypeMergeable(path, mergeableFileExtensions);
    const forMerge =
        fs.streams !== undefined &&
        currentPath !== undefined &&
        mergeable &&
        remote.contentSize <= MERGE_LIMIT &&
        ((await fs.stat(currentPath))?.size ?? 0) <= MERGE_LIMIT;

    const local =
        currentPath === undefined
            ? undefined
            : await inspectFile(fs, currentPath, forMerge);

    if (
        current &&
        (local?.hash !== current.observedHash || policy.isOversized(local.size))
    ) {
        throw new LocalChangesDuringReconciliation(current.path);
    }

    async function download(): Promise<RemoteContent> {
        if (fs.streams && !forMerge) {
            return fs.streams.stage(
                async (consume) => service.streamDocument(version, consume),
                remote.contentSize,
                currentPath
            );
        }

        const content = await service.getDocumentVersionContent(
            version,
            forMerge ? { limit: MERGE_LIMIT } : {}
        );

        return toHashedSnapshot({ content });
    }

    const remoteSnapshot = cached ?? (await download());
    const known = current?.baseContent;
    const base: MergeBase | undefined =
        known && known.version < remote.contentVersion
            ? {
                  hash: known.hash,
                  read: async () =>
                      service.getDocumentVersionContent(
                          { ...version, vaultUpdateId: known.version },
                          { limit: MERGE_LIMIT }
                      )
              }
            : undefined;

    const write = await planContentWrite(
        local,
        remoteSnapshot,
        mergeable,
        base,
        current?.discardedBranchHash
    );

    // Only the executor publishes this metadata, after the corresponding bytes.
    return {
        source: remoteSnapshot,
        write,
        content: {
            resultHash:
                write?.replacement.hash ?? local?.hash ?? remoteSnapshot.hash,
            base: { version: remote.contentVersion, hash: remoteSnapshot.hash },
            baseVersion: remote.version,
            ...(currentPath === undefined && { basePath: remote.path })
        }
    };
}

function mergeText(content: Uint8Array): string | undefined {
    return content.length <= MERGE_LIMIT ? tryDecodeText(content) : undefined;
}

async function readMergeBase(base: MergeBase): Promise<string | undefined> {
    try {
        return mergeText(await base.read());
    } catch (error) {
        // Missing history starts from empty text. Oversized history cannot be merged.
        if (error instanceof PermanentSyncError && error.status === 404) {
            return "";
        }

        if (error instanceof ContentLimitExceeded) {
            return undefined;
        }

        throw error;
    }
}
