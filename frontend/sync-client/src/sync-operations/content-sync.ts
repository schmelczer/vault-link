import type { SyncEventType } from "../services/protocol-types";
import { PushContentType } from "../services/protocol-types";
import { FileKind } from "../file-operations/filesystem-operations";
import { base64ToBytes, bytesToBase64 } from "byte-base64";
import { diff, undiff } from "reconcile-text";
import type {
    PendingRequest,
    ContentHead,
    DocumentState,
    DocumentId,
    RelativePath,
    VaultUpdateId
} from "../persistence/database";
import { toHashedSnapshot, type HashedSnapshot } from "../snapshot";
import type { FileApplication } from "../file-operations/file-application";
import type { Settings } from "../persistence/settings";
import type { SyncService } from "../services/sync-service";
import type { ServerConfig } from "../services/server-config";
import type { DocumentVersionWithoutContent } from "../services/types/DocumentVersionWithoutContent";
import type { PushContent } from "../services/types/PushContent";
import type { FixedSizeDocumentCache } from "../utils/data-structures/fix-sized-cache";
import { isBinary } from "../utils/is-binary";
import { isFileTypeMergeable } from "../utils/is-file-type-mergeable";
import { decodeText } from "../utils/decode-text";
import {
    LocalChangesDuringReconciliation,
    PermanentSyncError
} from "../errors/errors";
import { mergeContent } from "./content";
import {
    completeContentDownload,
    decideContentDownload,
    selectMergeBase,
    type ContentDownloadResult
} from "./content-plan";

export interface ContentDownloadInput {
    documentId: DocumentId;
    path: RelativePath;
    currentPath: RelativePath | undefined;
    document?: Readonly<DocumentState>;
    published: boolean;
    excluded: boolean;
}

// Store only the remote version metadata, never response content or cursors.
export function selectContentHead(version: ContentHead): ContentHead {
    return {
        vaultUpdateId: version.vaultUpdateId,
        contentSize: version.contentSize
    };
}

// Fetch and merge content, and encode uploads using the optional diff cache.
export class ContentSync {
    public constructor(
        private readonly database: {
            readonly state: {
                actualFileManifest: Readonly<Record<DocumentId, RelativePath>>;
            };
        },
        private readonly settings: Pick<Settings, "isIgnored" | "isOversized">,
        private readonly service: Pick<
            SyncService,
            "getDocumentMetadata" | "getDocumentVersionContent"
        >,
        private readonly files: Pick<FileApplication, "readSnapshot"> & {
            fs: Pick<FileApplication["fs"], "stat">;
        },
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
            const value = diff(decodeText(parent), decodeText(content));
            // Match the server's work bound; large edit sets remain syncable.
            if (value.length <= 10_000) {
                return { type: PushContentType.Diff, value };
            }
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

    public async planDownload(
        input: ContentDownloadInput
    ): Promise<ContentDownloadResult> {
        const { documentId: id, path, currentPath } = input;
        const decision = decideContentDownload({
            ...input,
            ignored: this.settings.isIgnored(path)
        });
        const { document } = decision;
        if (decision.type === "skip") {
            return { document };
        }

        const head =
            document.remote ?? (await this.service.getDocumentMetadata(id));
        // The transport is injectable; keep the runtime check for malformed responses.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition, @typescript-eslint/strict-boolean-expressions
        if (!head) {
            throw new PermanentSyncError(
                `File manifest references missing content: ${id}`
            );
        }

        document.remote = selectContentHead(head);
        if (this.settings.isOversized(head.contentSize)) {
            return { document };
        }

        const local =
            document.observedHash !== undefined &&
            currentPath !== undefined &&
            currentPath !== "" &&
            (await this.files.fs.stat(currentPath))?.kind === FileKind.File
                ? await this.files.readSnapshot(currentPath)
                : undefined;
        if (
            local !== undefined &&
            this.settings.isOversized(local.content.length)
        ) {
            return { document };
        }

        const requirement = selectMergeBase(document, local);
        if (requirement.type === "retry") {
            throw new LocalChangesDuringReconciliation();
        }

        const base =
            requirement.type === "version"
                ? await this.fetchSnapshot(
                      {
                          documentId: id,
                          vaultUpdateId: requirement.vaultUpdateId
                      },
                      path
                  )
                : requirement.type === "local"
                  ? requirement.snapshot
                  : undefined;
        // Cache the new head after the older merge base so it remains the most
        // recently used version and can back the follow-up local diff.
        const remote = await this.fetchSnapshot(
            { documentId: id, vaultUpdateId: head.vaultUpdateId },
            path
        );
        let result = remote;
        if (local !== undefined) {
            result = await mergeContent(
                path,
                base,
                local,
                remote,
                (await this.serverConfig.getConfig()).mergeableFileExtensions
            );
        }

        return completeContentDownload(
            document,
            head,
            local,
            remote,
            result,
            base
        );
    }

    public async cacheAcceptedUpload(
        pending: Extract<PendingRequest, { type: SyncEventType.Content }>,
        version: VaultUpdateId
    ): Promise<void> {
        const { content, parentVersionId } = pending.request;
        let bytes: Uint8Array | undefined = undefined;
        if (content.type === PushContentType.Snapshot) {
            bytes = base64ToBytes(content.value);
        } else {
            const parent =
                parentVersionId === null
                    ? undefined
                    : this.contentCache.get(parentVersionId);
            // A restart may have evicted the parent. Future uploads can use snapshots.
            if (!parent) {
                return;
            }

            const text = decodeText(parent);
            bytes = new TextEncoder().encode(undiff(text, content.value));
        }

        await this.cacheContent(
            version,
            this.database.state.actualFileManifest[pending.documentId],
            bytes
        );
    }

    private async cacheContent(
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
}
