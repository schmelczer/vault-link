import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { bytesToBase64 } from "byte-base64";
import { diff, reconcile } from "reconcile-text";
import type {
    ClientStore,
    DocState,
    DocumentId,
    InFlightDoc,
    RelativePath,
    RemoteDocMeta,
    VaultUpdateId
} from "../persistence/store";
import type { SyncService } from "../services/sync-service";
import type { PushContent } from "../services/types/PushContent";
import {
    decodeText,
    isBinary,
    isFileTypeMergeable,
    toHashedSnapshot,
    type HashedSnapshot
} from "../utils/content-utils";
import {
    LocalChangesDuringReconciliation,
    PermanentSyncError
} from "../errors/errors";
import type { PlannedContentWrite } from "../file-operations/file-apply";

export async function planContentWrite(
    path: RelativePath,
    base: HashedSnapshot | undefined,
    local: HashedSnapshot | undefined,
    remote: HashedSnapshot,
    extensions: string[]
): Promise<PlannedContentWrite | undefined> {
    if (!local) {
        return { replacement: remote };
    }

    if (local.hash === remote.hash || remote.hash === base?.hash) {
        return undefined;
    }

    const mergeableText =
        isFileTypeMergeable(path, extensions) &&
        !isBinary(local.content) &&
        !isBinary(remote.content) &&
        (!base || !isBinary(base.content));
    if (local.hash === base?.hash) {
        return { expected: local, replacement: remote, mergeableText };
    }

    if (mergeableText) {
        const merged = reconcile(
            base ? decodeText(base.content) : "",
            decodeText(local.content),
            decodeText(remote.content)
        );
        const replacement = await toHashedSnapshot({
            content: new TextEncoder().encode(merged.text)
        });
        return replacement.hash === local.hash
            ? undefined
            : { expected: local, replacement, mergeableText };
    }

    return {
        expected: local,
        replacement: remote,
        mergeableText,
        preserveLocal: true
    };
}

export function createUploadPayload(
    content: Uint8Array,
    base?: Uint8Array
): PushContent {
    if (base !== undefined && !isBinary(content) && !isBinary(base)) {
        return {
            type: "Diff",
            value: diff(decodeText(base), decodeText(content))
        };
    }

    return { type: "Snapshot", value: bytesToBase64(content) };
}

export async function planDownload(
    service: Pick<SyncService, "getConfig" | "getDocumentVersionContent">,
    fs: Pick<FileSystemOperations, "read">,
    store: Pick<ClientStore, "isOversized">,
    id: DocumentId,
    path: RelativePath,
    currentPath: RelativePath | undefined,
    doc: DocState,
    remote: RemoteDocMeta,
    inFlight: InFlightDoc | undefined,
    discardedBranchHash?: string
): Promise<PlannedContentWrite | undefined> {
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
            vaultUpdateId: remote.contentVersion
        })
    });
    const { mergeableFileExtensions } = await service.getConfig();

    let base: HashedSnapshot | undefined = undefined;
    if (local !== undefined) {
        if (local.hash === discardedBranchHash) {
            // An intentional server restore discards this already incorporated
            // version. A later local edit still needs conflict preservation.
            base = local;
        } else if (inFlight?.hash === remoteSnapshot.hash) {
            // The upload committed before its reply arrived.
            base = remoteSnapshot;
        } else if (
            doc.baseContent !== undefined &&
            doc.baseContent.version < remote.contentVersion
        ) {
            if (local.hash === doc.baseContent.hash) {
                base = local;
            } else if (remoteSnapshot.hash === doc.baseContent.hash) {
                base = remoteSnapshot;
            } else if (
                local.hash !== remoteSnapshot.hash &&
                isFileTypeMergeable(path, mergeableFileExtensions) &&
                !isBinary(local.content) &&
                !isBinary(remoteSnapshot.content)
            ) {
                base = await fetchMergeBase(
                    service,
                    id,
                    doc.baseContent.version
                );
            }
        }
    }

    const write = await planContentWrite(
        path,
        base,
        local,
        remoteSnapshot,
        mergeableFileExtensions
    );

    doc.baseVersion = remote.version;
    doc.baseContent = {
        version: remote.contentVersion,
        hash: remoteSnapshot.hash
    };
    if (local !== undefined) {
        doc.observedHash = local.hash;
    }

    return write;
}

export async function fetchMergeBase(
    service: Pick<SyncService, "getDocumentVersionContent">,
    documentId: DocumentId,
    vaultUpdateId: VaultUpdateId
): Promise<HashedSnapshot | undefined> {
    try {
        return await toHashedSnapshot({
            content: await service.getDocumentVersionContent({
                documentId,
                vaultUpdateId
            })
        });
    } catch (error) {
        if (
            error instanceof PermanentSyncError &&
            error.message.startsWith("HTTP 404:")
        ) {
            return undefined;
        }

        throw error;
    }
}
