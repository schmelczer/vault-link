import type { SyncEventType } from "../services/protocol-types";
import { PushContentType } from "../services/protocol-types";
import { FileKind } from "../file-operations/filesystem-operations";
import { base64ToBytes, bytesToBase64 } from "byte-base64";
import { diff, undiff } from "reconcile-text";
import type {
    Database,
    StoredDatabase,
    PendingRequest,
    ContentHead,
    DocumentId,
    RelativePath,
    VaultUpdateId
} from "../persistence/database";
import { toHashedSnapshot, type HashedSnapshot } from "../snapshot";
import type {
    FilePlanExecutor,
    PlannedContentWrite
} from "../file-operations/file-plan-executor";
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
        private readonly database: Database,
        private readonly settings: Settings,
        private readonly service: SyncService,
        private readonly files: FilePlanExecutor,
        private readonly serverConfig: ServerConfig,
        private readonly contentCache: FixedSizeDocumentCache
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
        next: StoredDatabase,
        id: DocumentId,
        path: RelativePath
    ): Promise<PlannedContentWrite | undefined> {
        const document = (next.documents[id] ??= {});
        const currentPath = this.database.state.actualFileManifest[id];
        if (currentPath === undefined) {
            delete document.observedHash;
        }

        if (
            document.observedHash !== undefined &&
            document.remote &&
            document.remote.vaultUpdateId <= (document.base?.vaultUpdateId ?? 0)
        ) {
            delete document.remote;
        }

        if (
            next.excluded?.[id] !== undefined ||
            this.settings.isIgnored(path) ||
            (next.parentFileManifest.entries[id] === undefined &&
                !document.remote) ||
            (currentPath !== undefined &&
                currentPath !== "" &&
                document.base &&
                document.observedHash !== undefined &&
                !document.remote)
        ) {
            return;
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
            return;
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
            return undefined;
        }

        if (
            document.base?.vaultUpdateId === null &&
            local &&
            local.hash !== document.base.hash
        ) {
            throw new LocalChangesDuringReconciliation();
        }

        const base =
            local && document.base
                ? document.base.vaultUpdateId === null
                    ? local
                    : await this.fetchSnapshot(
                          {
                              documentId: id,
                              vaultUpdateId: document.base.vaultUpdateId
                          },
                          path
                      )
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

        document.base = {
            vaultUpdateId: head.vaultUpdateId,
            hash: remote.hash
        };
        delete document.remote;
        document.observedHash = result.hash;
        return local?.hash === result.hash
            ? undefined
            : { expected: local, replacement: result };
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
