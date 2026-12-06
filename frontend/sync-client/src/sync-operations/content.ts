import { PushContentType } from "../services/protocol-types";
import {
    FileKind,
    type FileSystemOperations
} from "../file-operations/filesystem-operations";
import { bytesToBase64 } from "byte-base64";
import { diff } from "reconcile-text";
import type {
    ContentHead,
    DocState,
    DocumentId,
    RelativePath,
    VaultUpdateId
} from "../persistence/store";
import { toHashedSnapshot, type HashedSnapshot } from "../snapshot";
import type { Settings } from "../persistence/settings";
import type { SyncService } from "../services/sync-service";
import type { ServerConfig } from "../services/server-config";
import type { DocumentVersionWithoutContent } from "../services/types/DocumentVersionWithoutContent";
import type { PushContent } from "../services/types/PushContent";
import type { FixedSizeDocumentCache } from "../utils/data-structures/fix-sized-cache";
import { isBinary } from "../utils/is-binary";
import { isFileTypeMergeable } from "../utils/is-file-type-mergeable";
import { decodeText } from "../utils/decode-text";
import { createTextMerger } from "../utils/text-merge";
import {
    LocalChangesDuringReconciliation,
    PermanentSyncError
} from "../errors/errors";
import type { PlannedContentWrite } from "../file-operations/file-apply";

export interface ContentDownloadInput {
    documentId: DocumentId;
    path: RelativePath;
    currentPath: RelativePath | undefined;
    doc?: Readonly<DocState>;
    published: boolean;
    excluded: boolean;
    preRead?: HashedSnapshot;
}

export interface ContentDownloadResult {
    doc: DocState;
    write?: PlannedContentWrite;
}

export function selectContentHead(version: ContentHead): ContentHead {
    return {
        vaultUpdateId: version.vaultUpdateId,
        contentSize: version.contentSize
    };
}

export async function mergeContent(
    path: RelativePath,
    base: HashedSnapshot | undefined,
    local: HashedSnapshot,
    remote: HashedSnapshot,
    extensions: string[]
): Promise<HashedSnapshot> {
    if (local.hash === remote.hash) {
        return {
            ...remote,
            cursors: local.cursors
        };
    }

    if (!local.cursors && local.hash === base?.hash) {
        return remote;
    }

    if (remote.hash === base?.hash) {
        return local;
    }

    const mergeText = createTextMerger(path, base, local, remote, extensions);
    // Concurrent unmergeable edits keep the server's content.
    if (!mergeText) {
        return remote;
    }

    const merged = mergeText({
        text: decodeText(local.content),
        cursors: local.cursors
    });
    return toHashedSnapshot({
        content: new TextEncoder().encode(merged.text),
        cursors: local.cursors ? merged.cursors : undefined
    });
}

/** Fetch, merge, cache, and encode content using PushContent::Diff when cached. */
export class ContentSync {
    public constructor(
        private readonly settings: Pick<Settings, "isIgnored" | "isOversized">,
        private readonly service: Pick<
            SyncService,
            "getDocumentMetadata" | "getDocumentVersionContent"
        >,
        private readonly fs: Pick<FileSystemOperations, "stat" | "read">,
        private readonly serverConfig: Pick<ServerConfig, "getConfig">,
        private readonly contentCache: Pick<
            FixedSizeDocumentCache,
            "get" | "put"
        >
    ) {}

    public async createUploadPayload(
        path: RelativePath,
        parentVersionId: VaultUpdateId | undefined,
        snapshot: HashedSnapshot
    ): Promise<PushContent> {
        const { content } = snapshot;
        const parent =
            parentVersionId === undefined
                ? undefined
                : this.contentCache.get(parentVersionId);
        if (
            parent !== undefined &&
            !isBinary(content) &&
            !isBinary(parent) &&
            isFileTypeMergeable(
                path,
                (await this.serverConfig.getConfig()).mergeableFileExtensions
            )
        ) {
            return {
                type: PushContentType.Diff,
                value: diff(decodeText(parent), decodeText(content))
            };
        }

        return {
            type: PushContentType.Snapshot,
            value: bytesToBase64(content)
        };
    }

    public async fetchSnapshot(
        head: Pick<
            DocumentVersionWithoutContent,
            "documentId" | "vaultUpdateId"
        >,
        path: RelativePath
    ): Promise<HashedSnapshot> {
        const content = await this.service.getDocumentVersionContent(head);
        await this.cacheContent(head.vaultUpdateId, path, content);
        return toHashedSnapshot({ content });
    }

    public async cacheContent(
        updateId: VaultUpdateId,
        path: RelativePath | undefined,
        content: Uint8Array
    ): Promise<void> {
        if (
            path !== undefined &&
            !isBinary(content) &&
            isFileTypeMergeable(
                path,
                (await this.serverConfig.getConfig()).mergeableFileExtensions
            )
        ) {
            this.contentCache.put(updateId, content);
        }
    }

    public async planDownload(
        input: ContentDownloadInput
    ): Promise<ContentDownloadResult> {
        const { documentId: id, path, currentPath } = input;
        const doc: DocState = structuredClone(input.doc ?? {});
        if (currentPath === undefined) {
            delete doc.observedHash;
        }

        if (
            doc.observedHash !== undefined &&
            doc.remoteHead &&
            doc.remoteHead.vaultUpdateId <= (doc.baseContent?.version ?? 0)
        ) {
            delete doc.remoteHead;
        }

        const alreadyIncorporated =
            currentPath !== undefined &&
            currentPath !== "" &&
            (doc.baseContent !== undefined || doc.recoveryHash !== undefined) &&
            doc.observedHash !== undefined &&
            doc.remoteHead === undefined;
        if (
            input.excluded ||
            this.settings.isIgnored(path) ||
            (!input.published && doc.remoteHead === undefined) ||
            alreadyIncorporated
        ) {
            return { doc };
        }

        const head =
            doc.remoteHead ?? (await this.service.getDocumentMetadata(id));
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition, @typescript-eslint/strict-boolean-expressions
        if (!head) {
            throw new PermanentSyncError(
                `File manifest references missing content: ${id}`
            );
        }

        doc.remoteHead = selectContentHead(head);
        if (this.settings.isOversized(head.contentSize)) {
            return { doc };
        }

        const local = await this.readLocalForMerge(
            doc,
            currentPath,
            input.preRead
        );
        if (
            local !== undefined &&
            this.settings.isOversized(local.content.length)
        ) {
            return { doc };
        }

        let base: HashedSnapshot | undefined = undefined;
        if (local !== undefined) {
            if (doc.recoveryHash !== undefined) {
                if (doc.recoveryHash !== local.hash) {
                    throw new LocalChangesDuringReconciliation();
                }

                base = local;
            } else if (doc.baseContent !== undefined) {
                base = await this.fetchSnapshot(
                    {
                        documentId: id,
                        vaultUpdateId: doc.baseContent.version
                    },
                    path
                );
            }
        }

        // Cache the new head after the older merge base so it remains MRU for diffs.
        const remote = await this.fetchSnapshot(
            { documentId: id, vaultUpdateId: head.vaultUpdateId },
            path
        );
        const result =
            local !== undefined
                ? await mergeContent(
                      path,
                      base,
                      local,
                      remote,
                      (await this.serverConfig.getConfig())
                          .mergeableFileExtensions
                  )
                : remote;

        const incorporated: DocState = {
            ...doc,
            baseContent: { version: head.vaultUpdateId, hash: remote.hash },
            observedHash: result.hash
        };
        delete incorporated.remoteHead;
        delete incorporated.recoveryHash;

        return {
            doc: incorporated,
            ...(local?.hash === result.hash
                ? {}
                : {
                      write: {
                          expected: local,
                          replacement: result,
                          reconciliation: { base, remote }
                      }
                  })
        };
    }

    private async readLocalForMerge(
        doc: Readonly<DocState>,
        currentPath: RelativePath | undefined,
        preRead: HashedSnapshot | undefined
    ): Promise<HashedSnapshot | undefined> {
        if (
            doc.observedHash === undefined ||
            currentPath === undefined ||
            currentPath === ""
        ) {
            return undefined;
        }

        if (preRead !== undefined) {
            return preRead;
        }

        if ((await this.fs.stat(currentPath))?.kind !== FileKind.File) {
            return undefined;
        }

        const snapshot = await this.fs.read(currentPath);
        return snapshot ? toHashedSnapshot(snapshot) : undefined;
    }
}
