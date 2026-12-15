import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { bytesToBase64 } from "byte-base64";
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
import type { SyncService } from "../services/sync-service";
import type { PushContent } from "../services/types/PushContent";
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

export interface PlannedContentWrite {
    expected?: HashedSnapshot;
    replacement: HashedSnapshot;
    mergeableText?: boolean;
    preserveLocal?: boolean;
}

export interface DownloadPlan {
    write: PlannedContentWrite | undefined;
    baseContent: ContentBase;
    baseVersion: VaultUpdateId;
    observedHash: string;
}

type MergeBase = HashedSnapshot | (() => Promise<HashedSnapshot | undefined>);

export async function planContentWrite(
    path: RelativePath,
    base: MergeBase | undefined,
    local: HashedSnapshot | undefined,
    remote: HashedSnapshot,
    extensions: string[]
): Promise<PlannedContentWrite | undefined> {
    if (!local) {
        return { replacement: remote };
    }

    if (local.hash === remote.hash) {
        return undefined;
    }

    const localText = isFileTypeMergeable(path, extensions)
        ? tryDecodeText(local.content)
        : undefined;
    const remoteText =
        localText === undefined ? undefined : tryDecodeText(remote.content);
    const mergeableText = localText !== undefined && remoteText !== undefined;
    // Only concurrent text edits need to download a historical version.
    if (typeof base === "function") {
        base = mergeableText ? await base() : undefined;
    }

    if (remote.hash === base?.hash) {
        return undefined;
    }

    if (local.hash === base?.hash) {
        return { expected: local, replacement: remote, mergeableText };
    }

    if (mergeableText) {
        const original = base ? tryDecodeText(base.content) : "";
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

export function createUploadPayload(content: Uint8Array): PushContent {
    return { type: "Snapshot", value: bytesToBase64(content) };
}

export async function prepareDownload(
    service: Pick<SyncService, "getConfig" | "getDocumentVersionContent">,
    fs: Pick<FileSystemOperations, "read">,
    store: Pick<ClientStore, "isOversized">,
    id: DocumentId,
    path: RelativePath,
    currentPath: RelativePath | undefined,
    doc: Readonly<DocState>,
    remote: RemoteDocMeta,
    stateTag: string
): Promise<DownloadPlan> {
    let local: HashedSnapshot | undefined = undefined;
    if (currentPath !== undefined) {
        const snapshot = await fs.read(currentPath);
        if (
            snapshot === undefined ||
            store.isOversized(snapshot.content.length)
        ) {
            throw new LocalChangesDuringReconciliation(currentPath);
        }

        local = await toHashedSnapshot(snapshot);
    }

    const remoteSnapshot = await toHashedSnapshot({
        content: await service.getDocumentVersionContent({
            documentId: id,
            vaultUpdateId: remote.contentVersion,
            stateTag
        })
    });
    const { mergeableFileExtensions } = await service.getConfig();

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
            base = async (): Promise<HashedSnapshot | undefined> =>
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

async function fetchMergeBase(
    service: Pick<SyncService, "getDocumentVersionContent">,
    documentId: DocumentId,
    vaultUpdateId: VaultUpdateId,
    stateTag: string
): Promise<HashedSnapshot | undefined> {
    try {
        return await toHashedSnapshot({
            content: await service.getDocumentVersionContent({
                documentId,
                vaultUpdateId,
                stateTag
            })
        });
    } catch (error) {
        if (error instanceof PermanentSyncError && error.status === 404) {
            return undefined;
        }

        throw error;
    }
}
