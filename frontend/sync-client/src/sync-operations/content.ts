import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { reconcile } from "reconcile-text";
import type {
    ClientStore,
    DocState,
    DocumentId,
    ContentBase,
    RelativePath,
    RemoteDocMeta,
    VaultUpdateId
} from "../persistence/store";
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

// The diff's WebAssembly heap stays allocated during later transfers.
// Bound each input before decoding, including the historical version.
export const MERGE_LIMIT = 16 * 1024;

export interface PlannedContentWrite {
    expected?: HashedSnapshot | FileDigest;
    replacement: HashedSnapshot | StagedFile;
    mergeableText?: boolean;
    preserveLocal?: boolean;
}

export interface DownloadPlan {
    write: PlannedContentWrite | undefined;
    baseContent: ContentBase;
    baseVersion: VaultUpdateId;
    observedHash: string;
}

type MergeBase =
    | FileDigest
    | HashedSnapshot
    | (() => Promise<HashedSnapshot | undefined | null>);

export async function planContentWrite(
    path: RelativePath,
    base: MergeBase | undefined,
    local: HashedSnapshot | FileDigest | undefined,
    remote: HashedSnapshot | StagedFile,
    extensions: string[]
): Promise<PlannedContentWrite | undefined> {
    if (!local) {
        return { replacement: remote };
    }

    if (local.hash === remote.hash) {
        return undefined;
    }

    const localText = isFileTypeMergeable(path, extensions)
        ? mergeText(local)
        : undefined;
    const remoteText = localText === undefined ? undefined : mergeText(remote);
    const mergeableText = localText !== undefined && remoteText !== undefined;

    // Only concurrent text edits need to download a historical version.
    if (typeof base === "function") {
        const fetched = mergeableText ? await base() : undefined;

        // A known oversized ancestor is different from an empty ancestor.
        if (fetched === null) {
            return {
                expected: local,
                replacement: remote,
                preserveLocal: true
            };
        }

        base = fetched;
    }

    if (remote.hash === base?.hash) {
        return undefined;
    }

    if (local.hash === base?.hash) {
        return { expected: local, replacement: remote, mergeableText };
    }

    if (mergeableText) {
        const original = base ? mergeText(base) : "";

        if (original !== undefined) {
            const merged = reconcile(original, localText, remoteText);
            const replacement = await toHashedSnapshot({
                content: new TextEncoder().encode(merged.text)
            });

            return replacement.hash === local.hash
                ? undefined
                : { expected: local, replacement, mergeableText };
        }
    }

    return {
        expected: local,
        replacement: remote,
        mergeableText: false,
        preserveLocal: true
    };
}

export async function prepareDownload(
    service: Pick<
        SyncService,
        "getConfig" | "getDocumentVersionContent" | "streamDocument"
    >,
    fs: Pick<FileSystemOperations, "read" | "streams" | "stat">,
    store: Pick<ClientStore, "isOversized">,
    id: DocumentId,
    path: RelativePath,
    currentPath: RelativePath | undefined,
    doc: Readonly<DocState>,
    remote: RemoteDocMeta,
    stateTag: string
): Promise<DownloadPlan> {
    const version = {
        documentId: id,
        vaultUpdateId: remote.contentVersion,
        stateTag
    };

    const { mergeableFileExtensions } = await service.getConfig();
    const forMerge =
        fs.streams !== undefined &&
        currentPath !== undefined &&
        isFileTypeMergeable(path, mergeableFileExtensions) &&
        remote.contentSize <= MERGE_LIMIT &&
        ((await fs.stat(currentPath))?.size ?? 0) <= MERGE_LIMIT;

    const local =
        currentPath === undefined
            ? undefined
            : await inspectFile(fs, currentPath, forMerge);

    if (
        currentPath !== undefined &&
        (!local || store.isOversized(local.size))
    ) {
        throw new LocalChangesDuringReconciliation(currentPath);
    }

    const remoteSnapshot =
        fs.streams && !forMerge
            ? await fs.streams.stage(
                  async (consume) => service.streamDocument(version, consume),
                  remote.contentSize,
                  currentPath
              )
            : await toHashedSnapshot({
                  content: await service.getDocumentVersionContent(
                      version,
                      undefined,
                      fs.streams ? MERGE_LIMIT : undefined
                  )
              });

    const known = doc.baseContent;
    let base: MergeBase | undefined = undefined;

    if (local && local.hash === doc.discardedBranchHash) {
        // A restore discards a clean version. Preserve any subsequent edits.
        base = local;
    } else if (known && known.version < remote.contentVersion) {
        if (local?.hash === known.hash) {
            base = local;
        } else if (remoteSnapshot.hash === known.hash) {
            base = remoteSnapshot;
        } else {
            base = async (): Promise<HashedSnapshot | undefined | null> =>
                fetchMergeBase(service, id, known.version, stateTag);
        }
    }

    const write = await planContentWrite(
        path,
        base,
        local,
        remoteSnapshot,
        mergeableFileExtensions
    );

    if (!write && "dispose" in remoteSnapshot) {
        remoteSnapshot.dispose();
    }

    // Only the executor publishes this metadata, after the corresponding bytes.
    return {
        write,
        baseVersion: remote.version,
        baseContent: {
            version: remote.contentVersion,
            hash: remoteSnapshot.hash
        },
        observedHash:
            write?.replacement.hash ?? local?.hash ?? remoteSnapshot.hash
    };
}

function mergeText(file: HashedSnapshot | FileDigest): string | undefined {
    return file.content && file.content.length <= MERGE_LIMIT
        ? tryDecodeText(file.content)
        : undefined;
}

async function fetchMergeBase(
    service: Pick<SyncService, "getDocumentVersionContent">,
    documentId: DocumentId,
    vaultUpdateId: VaultUpdateId,
    stateTag: string
): Promise<HashedSnapshot | undefined | null> {
    try {
        return await toHashedSnapshot({
            content: await service.getDocumentVersionContent(
                {
                    documentId,
                    vaultUpdateId,
                    stateTag
                },
                undefined,
                MERGE_LIMIT
            )
        });
    } catch (error) {
        if (error instanceof ContentLimitExceeded) {
            return null;
        }

        if (error instanceof PermanentSyncError && error.status === 404) {
            return undefined;
        }

        throw error;
    }
}
