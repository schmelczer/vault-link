import type {
    ContentHash,
    DocumentId,
    RelativePath,
    StateTag
} from "../domain";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { chooseContent } from "./document-policy";
import { mergeChanges } from "./merge-text";
import type { TransferTracker } from "./transfer-progress";
import { MERGE_LIMIT } from "../consts";
import type {
    DocumentBase,
    DownloadedContent,
    MaterializedFile,
    RemoteDocMeta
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
import { SyncError } from "../errors/errors";

type LocalContent = HashedSnapshot | FileDigest;
type RemoteContent = HashedSnapshot | StagedFile;

export type PlannedContentWrite =
    | {
          kind: "replace";
          expected: LocalContent | undefined;
          replacement: RemoteContent;
      }
    | { kind: "preserve"; expected: LocalContent; cached?: HashedSnapshot };

interface MergeBase {
    hash: ContentHash;
    read?: () => Promise<Uint8Array>;
}

export async function planContentWrite(
    local: LocalContent | undefined,
    remote: { hash: ContentHash; read: () => Promise<RemoteContent> },
    mergeable: boolean,
    base?: MergeBase
): Promise<PlannedContentWrite | undefined> {
    const choice = chooseContent(local?.hash, remote.hash, base?.hash);

    if (choice === "keep") {
        return undefined;
    }

    if (!local || choice === "replace") {
        return {
            kind: "replace",
            expected: local,
            replacement: await remote.read()
        };
    }

    // Move a conflicting file before fetching bytes for its final path.
    const localText =
        mergeable && local.content ? mergeText(local.content) : undefined;

    if (localText === undefined) {
        return { kind: "preserve", expected: local };
    }

    const cached = await remote.read();
    if (!cached.content) {
        cached.dispose();
        throw new Error("A text merge requires a buffered download.");
    }

    const fallback: PlannedContentWrite = {
        kind: "preserve",
        expected: local,
        cached
    };
    const remoteText = mergeText(cached.content);

    if (remoteText === undefined) {
        return fallback;
    }

    // Only concurrent text edits need a historical download.
    const original = base?.read ? await readMergeBase(base.read) : "";

    if (original === undefined) {
        return fallback;
    }

    const text = mergeChanges(original, localText, remoteText);
    if (text === undefined) {
        return fallback;
    }

    const replacement = await toHashedSnapshot({
        content: new TextEncoder().encode(text)
    });

    return replacement.hash === local.hash
        ? undefined
        : { kind: "replace", expected: local, replacement };
}

export interface DownloadContext {
    transfers: TransferTracker;
    fs: FileSystemOperations;
    signal: AbortSignal;
    service: Pick<SyncService, "getDocumentVersionContent" | "streamDocument">;
    mergeableFileExtensions: string[];
}

export interface DownloadTarget {
    id: DocumentId;
    path: RelativePath;
    remote: RemoteDocMeta;
    stateTag: StateTag;
}

export async function prepareDownload(
    context: DownloadContext,
    target: DownloadTarget,
    current: (DocumentBase & MaterializedFile) | undefined,
    cached?: HashedSnapshot
): Promise<{
    write: PlannedContentWrite | undefined;
    content: DownloadedContent;
}> {
    const { fs, signal, mergeableFileExtensions } = context;
    const { path, remote } = target;
    const base = mergeBase(context, target, current);

    // A reserved name without shared bytes belongs to a deferred download.
    // A new local file there is independent, even if both are text.
    const mergeable =
        (current?.basePath === undefined || base !== undefined) &&
        remote.contentSize <= MERGE_LIMIT &&
        isFileTypeMergeable(path, mergeableFileExtensions);
    const buffer =
        fs.streams !== undefined &&
        current !== undefined &&
        mergeable &&
        ((await fs.stat(current.path))?.size ?? 0) <= MERGE_LIMIT;

    const local = current
        ? await inspectFile(fs, current.path, signal, buffer)
        : undefined;
    if (current && local?.hash !== current.observedHash) {
        throw SyncError.localChange(current.path);
    }

    const write = await planContentWrite(
        local,
        {
            hash: remote.contentHash,
            read: async () =>
                cached ?? download(context, target, current?.path, buffer)
        },
        mergeable,
        base
    );

    // The merged bytes may still need uploading against the downloaded version.
    const resultHash =
        write?.kind === "replace"
            ? write.replacement.hash
            : (local?.hash ?? remote.contentHash);

    return {
        write,
        content: {
            resultHash,
            base: { version: remote.contentVersion, hash: remote.contentHash },
            baseVersion: remote.version,
            ...(!current && { basePath: remote.path })
        }
    };
}

function mergeBase(
    { service }: DownloadContext,
    { id, stateTag }: DownloadTarget,
    current?: DocumentBase
): MergeBase | undefined {
    const known = current?.baseContent;
    if (!known) {
        // After a restore only the old digest is still meaningful.
        const hash = current?.discardedBranchHash;
        return hash && { hash };
    }

    return {
        hash: known.hash,
        read: async () =>
            service.getDocumentVersionContent(
                {
                    documentId: id,
                    stateTag,
                    vaultUpdateId: known.version,
                    contentHash: known.hash
                },
                { limit: MERGE_LIMIT }
            )
    };
}

async function download(
    { fs, service, transfers, signal }: DownloadContext,
    { id, path, remote, stateTag }: DownloadTarget,
    currentPath: RelativePath | undefined,
    buffer: boolean
): Promise<RemoteContent> {
    const { contentHash, contentSize, contentVersion } = remote;
    const version = {
        documentId: id,
        stateTag,
        vaultUpdateId: contentVersion,
        contentHash,
        contentSize
    };

    return transfers.track(
        "download",
        path,
        contentSize,
        async (onProgress) => {
            if (!fs.streams || buffer) {
                const bytes = await service.getDocumentVersionContent(version, {
                    ...(buffer && { limit: MERGE_LIMIT }),
                    onProgress
                });

                return { content: new Uint8Array(bytes), hash: contentHash };
            }

            const staged = await fs.streams.stage(
                async (consume) =>
                    service.streamDocument(
                        version,
                        consume,
                        signal,
                        onProgress
                    ),
                contentSize,
                currentPath
            );

            if (staged.hash !== contentHash) {
                staged.dispose();
                throw SyncError.protocol(
                    "The download does not match the saved digest for " + path,
                    "automatic"
                );
            }

            return staged;
        }
    );
}

function mergeText(content: Uint8Array): string | undefined {
    return content.length <= MERGE_LIMIT ? tryDecodeText(content) : undefined;
}

async function readMergeBase(
    read: () => Promise<Uint8Array>
): Promise<string | undefined> {
    try {
        return mergeText(await read());
    } catch (error) {
        // Missing history starts from empty text. Oversized history cannot be merged.
        if (
            error instanceof SyncError &&
            error.failure.action === "checkServer" &&
            error.failure.status === 404
        ) {
            return "";
        }

        if (error instanceof ContentLimitExceeded) {
            return undefined;
        }

        throw error;
    }
}
