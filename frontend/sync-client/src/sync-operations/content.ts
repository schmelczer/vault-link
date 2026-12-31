import type {
    ContentHash,
    DocumentId,
    RelativePath,
    StateTag
} from "../domain";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { chooseContent } from "./document-policy";
import { mergeChanges } from "./merge-text";
import type { ReportProgress, TransferTracker } from "./transfer-progress";
import { MERGE_LIMIT } from "../consts";
import {
    sharedContentHash,
    type DocumentBase,
    type DownloadedContent,
    type MaterializedFile,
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
    read: () => Promise<Uint8Array>;
}

export async function planContentWrite(
    local: LocalContent | undefined,
    remote: { hash: ContentHash; read: () => Promise<RemoteContent> },
    mergeable: boolean,
    base?: MergeBase,
    discardedBranchHash?: ContentHash
): Promise<PlannedContentWrite | undefined> {
    const shared = base?.hash ?? discardedBranchHash;
    const choice = chooseContent(local?.hash, remote.hash, shared);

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
    const original = base ? await readMergeBase(base) : "";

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
    transfers?: TransferTracker;
    fs: FileSystemOperations;
    signal?: AbortSignal;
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
    {
        fs,
        service,
        signal,
        mergeableFileExtensions,
        transfers
    }: DownloadContext,
    { id, path, remote, stateTag }: DownloadTarget,
    current: (DocumentBase & MaterializedFile) | undefined,
    cached?: HashedSnapshot
): Promise<{
    write: PlannedContentWrite | undefined;
    content: DownloadedContent;
}> {
    const currentPath = current?.path;
    const version = {
        documentId: id,
        vaultUpdateId: remote.contentVersion,
        contentHash: remote.contentHash,
        stateTag
    };

    // A deferred first download reserves a name without sharing any bytes.
    // A local file created there while waiting is an independent document.
    const awaitingFirstDownload =
        current?.basePath !== undefined &&
        sharedContentHash(current) === undefined;
    const mergeable =
        !awaitingFirstDownload &&
        remote.contentSize <= MERGE_LIMIT &&
        isFileTypeMergeable(path, mergeableFileExtensions);
    const forMerge =
        fs.streams !== undefined &&
        currentPath !== undefined &&
        mergeable &&
        ((await fs.stat(currentPath))?.size ?? 0) <= MERGE_LIMIT;

    const local =
        currentPath === undefined
            ? undefined
            : await inspectFile(fs, currentPath, signal, forMerge);

    if (current && local?.hash !== current.observedHash) {
        throw SyncError.localChange(current.path);
    }

    async function download(report?: ReportProgress): Promise<RemoteContent> {
        if (fs.streams && !forMerge) {
            const staged = await fs.streams.stage(
                async (consume) =>
                    service.streamDocument(version, consume, signal, report),
                remote.contentSize,
                currentPath
            );

            if (staged.hash !== remote.contentHash) {
                staged.dispose();
                throw SyncError.protocol(
                    "The download does not match the saved digest for " + path,
                    "automatic"
                );
            }

            return staged;
        }

        const content = await service.getDocumentVersionContent(version, {
            ...(forMerge && { limit: MERGE_LIMIT }),
            ...(report && { onProgress: report })
        });

        if (content.length !== remote.contentSize) {
            throw SyncError.protocol(
                "Unexpected document length for " + path,
                "automatic"
            );
        }

        // The buffered reader already verified the bytes against this digest.
        return {
            content: new Uint8Array(content),
            hash: remote.contentHash
        };
    }

    const known = current?.baseContent;
    const base: MergeBase | undefined =
        known && known.version < remote.contentVersion
            ? {
                  hash: known.hash,
                  read: async () =>
                      service.getDocumentVersionContent(
                          {
                              ...version,
                              vaultUpdateId: known.version,
                              contentHash: known.hash
                          },
                          { limit: MERGE_LIMIT }
                      )
              }
            : undefined;

    const write = await planContentWrite(
        local,
        {
            hash: remote.contentHash,
            read: async () =>
                cached ??
                (transfers
                    ? transfers.track(
                          "download",
                          path,
                          remote.contentSize,
                          download
                      )
                    : download())
        },
        mergeable,
        base,
        current?.discardedBranchHash
    );

    // Only the executor publishes this metadata, after the corresponding bytes.
    return {
        write,
        content: {
            resultHash:
                write?.kind === "replace"
                    ? write.replacement.hash
                    : (local?.hash ?? remote.contentHash),
            base: { version: remote.contentVersion, hash: remote.contentHash },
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
