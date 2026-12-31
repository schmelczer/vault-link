import {
    serverConfig,
    vaultSnapshot,
    uploadStatus,
    documentUpdate,
    documentHistory,
    trashPage,
    type VaultSnapshot,
    type DocumentUpdateResponse,
    type UploadStatus,
    type HistoryVersion,
    type TrashPage
} from "./http-response";
import { hash, type HashedSnapshot } from "../utils/content-utils";
import type { ReportProgress } from "../sync-operations/transfer-progress";
import type { UploadSource } from "../file-operations/streams";
import { systemClock, type SyncClock } from "./clock";
import { MIN_STREAMING_TIMEOUT_MS } from "../consts";
import type {
    DeviceId,
    RequestId,
    ContentHash,
    DocumentId,
    RelativePath,
    StateTag,
    VaultUpdateId
} from "../domain";
import { getVaultUrl, type SyncSettings } from "../persistence/settings";
import type { PutDocument } from "./types/PutDocument";
import type { ServerConfigResponse } from "./types/ServerConfigResponse";
import {
    asSyncError,
    classifySyncError,
    type SyncFailure,
    SyncError,
    isStorageFull,
    SyncResetError
} from "../errors/errors";
import {
    fetchTransport,
    type DocumentBody,
    type HttpReply,
    type HttpTransport
} from "./http-transport";

export type {
    HistoryVersion,
    DeletedDocument,
    TrashPage
} from "./http-response";

export type ConnectionResult =
    | { isSuccessful: true; serverVersion: string }
    | { isSuccessful: false; error: SyncFailure };

export interface DocumentVersion {
    documentId: DocumentId;
    vaultUpdateId: VaultUpdateId;
    stateTag: StateTag;
    contentHash: ContentHash;
    contentSize?: number;
}

export class ContentLimitExceeded extends Error {}

interface RequestOptions {
    uploadPath?: RelativePath;
    onProgress?: ReportProgress;
    body?: DocumentBody;
    consume?: (chunk: Uint8Array) => void;
    signal?: AbortSignal;
    headers?: Record<string, string>;
    sessionBound?: boolean;
    allowNotModified?: boolean;
    largeTransfer?: boolean;
}

export class SyncService {
    public session = AbortSignal.abort(new SyncResetError());
    private cachedConfig: Promise<ServerConfigResponse> | undefined;

    // The settings UI can report a failed attempt even after the cache is
    // cleared for the next retry. Standalone probes never overwrite it.

    public constructor(
        private readonly deviceId: DeviceId,
        private readonly getSettings: () => SyncSettings,
        private readonly transport: HttpTransport = fetchTransport(),
        private readonly clock: SyncClock = systemClock
    ) {}

    public resetConfig(): void {
        this.cachedConfig = undefined;
    }

    public async getConfig(): Promise<ServerConfigResponse> {
        if (!this.cachedConfig) {
            const pending = this.fetchConfig(true).catch((error: unknown) => {
                if (this.cachedConfig === pending) {
                    this.cachedConfig = undefined;
                }

                throw error;
            });

            this.cachedConfig = pending;
        }

        return this.cachedConfig;
    }

    public async checkConnection(): Promise<ConnectionResult> {
        try {
            const result = await this.fetchConfig(false);

            return {
                isSuccessful: true,
                serverVersion: result.serverVersion
            };
        } catch (error) {
            return {
                isSuccessful: false,
                error: classifySyncError(error)
            };
        }
    }

    public async getVaultSnapshot(
        ifNoneMatch?: StateTag,
        baseStateTag = ifNoneMatch
    ): Promise<VaultSnapshot | undefined> {
        const query =
            baseStateTag === undefined
                ? ""
                : `?baseStateTag=${encodeURIComponent(baseStateTag)}`;

        return this.request(
            `/vault-snapshot${query}`,
            {
                headers:
                    ifNoneMatch === undefined
                        ? {}
                        : {
                              "If-None-Match": `"${ifNoneMatch}"`
                          },
                allowNotModified: ifNoneMatch !== undefined
            },
            async (response) => {
                if (response.status === 304) {
                    return undefined;
                }

                return vaultSnapshot(
                    await response.json(),
                    baseStateTag !== undefined
                );
            }
        );
    }

    public async putDocument(
        documentId: DocumentId,
        metadata: Omit<PutDocument, "deviceId" | "requestId"> & {
            requestId: RequestId;
            path: RelativePath | null;
            parentVersionId: VaultUpdateId | null;
            baseStateTag: StateTag;
            restoreFrom?: VaultUpdateId;
        },
        file?: UploadSource | HashedSnapshot,
        onProgress?: ReportProgress
    ): Promise<DocumentUpdateResponse> {
        const upload: PutDocument = { ...metadata, deviceId: this.deviceId };

        return this.json(
            `/documents/${documentId}`,
            (value) => documentUpdate(value, documentId, metadata.path, file),
            {
                body: { metadata: JSON.stringify(upload), file },
                ...(file &&
                    metadata.path !== null && { uploadPath: metadata.path }),
                ...(onProgress && { onProgress })
            }
        );
    }

    public async getTrash(before?: VaultUpdateId): Promise<TrashPage> {
        const query = new URLSearchParams({ page_size: "20" });
        if (before !== undefined) {
            query.set("before", String(before));
        }

        return this.json(`/trash?${query.toString()}`, trashPage);
    }

    public async getDocumentHistory(
        documentId: DocumentId,
        pageSize: number,
        before?: VaultUpdateId
    ): Promise<HistoryVersion[]> {
        const query = new URLSearchParams({ page_size: String(pageSize) });

        if (before !== undefined) {
            query.set("before", String(before));
        }

        return this.json(
            `/documents/${documentId}/history?${query.toString()}`,
            (value) => documentHistory(value, documentId)
        );
    }

    public async getUploadStatus(
        documentId: DocumentId,
        requestId: RequestId,
        baseStateTag: StateTag,
        metadata?: { path: RelativePath | null; parent: VaultUpdateId }
    ): Promise<UploadStatus> {
        const query = new URLSearchParams({ requestId, baseStateTag });

        if (metadata) {
            // Validate the protocol before relying on a missing metadata receipt.
            await this.getConfig();

            if (metadata.path !== null) {
                query.set("renamePath", metadata.path);
            }

            query.set("parentVersionId", String(metadata.parent));
        }

        return this.json(
            `/documents/${documentId}/upload-status?${query.toString()}`,
            uploadStatus
        );
    }

    public async streamDocument(
        version: DocumentVersion,
        consume: (chunk: Uint8Array) => void,
        signal?: AbortSignal,
        onProgress?: ReportProgress
    ): Promise<void> {
        return this.request(
            contentPath(version),
            {
                ...(signal && { signal }),
                largeTransfer: true,
                ...(onProgress && { onProgress }),
                consume
            },
            async () => undefined
        );
    }

    public async getDocumentVersionContent(
        version: DocumentVersion,
        {
            signal,
            limit,
            onProgress
        }: {
            signal?: AbortSignal;
            limit?: number;
            onProgress?: ReportProgress;
        } = {}
    ): Promise<Uint8Array> {
        if (limit !== undefined) {
            const bytes = new Uint8Array(limit);
            let size = 0;

            await this.request(
                contentPath(version),
                {
                    ...(signal && { signal }),
                    ...(onProgress && { onProgress }),
                    consume: (chunk) => {
                        if (chunk.length > limit - size) {
                            throw new ContentLimitExceeded();
                        }

                        bytes.set(chunk, size);
                        size += chunk.length;
                    }
                },
                async () => undefined
            );

            return checkedContent(version, bytes.subarray(0, size));
        }

        return this.request(
            contentPath(version),
            {
                ...(signal && { signal }),
                ...(onProgress && { onProgress })
            },
            async (response) =>
                checkedContent(
                    version,
                    new Uint8Array(await response.arrayBuffer())
                )
        );
    }

    private async fetchConfig(
        sessionBound: boolean
    ): Promise<ServerConfigResponse> {
        return this.json("/config", serverConfig, { sessionBound });
    }

    private async json<T>(
        path: string,
        decode: (value: unknown) => T,
        options: RequestOptions = {}
    ): Promise<T> {
        return this.request(path, options, async (response) =>
            decode(await response.json())
        );
    }

    private async request<T>(
        path: string,
        {
            body,
            uploadPath,
            consume,
            headers,
            signal: callerSignal,
            onProgress,
            sessionBound = true,
            largeTransfer = false,
            allowNotModified = false
        }: RequestOptions,
        decode: (response: HttpReply) => Promise<T>
    ): Promise<T> {
        const settings = this.getSettings();
        const { token, requestTimeoutMs } = settings;
        const url = getVaultUrl(settings) + path;

        const streaming =
            largeTransfer || (body?.file !== undefined && "pump" in body.file);
        const deadline = streaming
            ? transferDeadline(
                  this.clock,
                  Math.max(requestTimeoutMs, MIN_STREAMING_TIMEOUT_MS),
                  onProgress
              )
            : undefined;
        const progress = deadline?.progress ?? onProgress;
        const signals = [
            deadline?.signal ?? this.clock.timeoutSignal(requestTimeoutMs)
        ];

        if (sessionBound) {
            signals.push(this.session);
        }

        if (callerSignal) {
            signals.push(callerSignal);
        }

        const signal = AbortSignal.any(signals);

        try {
            signal.throwIfAborted();

            const response = await this.transport(url, {
                headers: {
                    ...headers,
                    Authorization: `Bearer ${token}`
                },
                signal,
                body,
                consume,
                ...(progress && { onProgress: progress })
            });

            signal.throwIfAborted();

            if (
                !response.ok &&
                !(allowNotModified && response.status === 304)
            ) {
                await throwResponseError(response, uploadPath);
            }

            return await decode(response);
        } catch (error) {
            // Preserve control flow for bounded reads and deferrable disk
            // failures from the streaming consumer until the file executor.
            if (error instanceof ContentLimitExceeded || isStorageFull(error)) {
                throw error;
            }

            if (error instanceof SyntaxError) {
                throw SyncError.protocol(error.message, "automatic", {
                    cause: error
                });
            }

            throw asSyncError(error, {
                kind: "connectivity",
                action: "checkConnection",
                retry: "automatic"
            });
        } finally {
            deadline?.dispose();

            // A pause or deadline takes precedence even if the transport ignored the signal.
            signal.throwIfAborted();
        }
    }
}

// A slow stream is still healthy while bytes are moving. Only cumulative
// progress extends the deadline. Stalled headers and replies stay bounded.
function transferDeadline(
    clock: SyncClock,
    ms: number,
    report?: ReportProgress
): { signal: AbortSignal; progress: ReportProgress; dispose: () => void } {
    const controller = new AbortController();
    let received = 0;
    let active = true;

    const expire = (): void => {
        controller.abort(new DOMException("Transfer stalled", "TimeoutError"));
    };

    let cancel = clock.after(ms, expire, true);

    return {
        signal: controller.signal,
        progress(bytes: number): void {
            if (!active || !Number.isFinite(bytes) || bytes <= received) {
                return;
            }

            received = bytes;
            cancel();
            cancel = clock.after(ms, expire, true);
            report?.(bytes);
        },
        dispose(): void {
            active = false;
            cancel();
        }
    };
}

async function throwResponseError(
    response: HttpReply,
    uploadPath?: RelativePath
): Promise<never> {
    const { status } = response;
    const text = await response.text().catch(() => "");
    const message = `HTTP ${status}: ${text}`;

    if (status === 401 || status === 403) {
        throw SyncError.authentication(message, status);
    }

    if (status === 413 && uploadPath !== undefined) {
        throw new SyncError(message, {
            kind: "storage",
            action: "reduceFileSize",
            retry: "nextSync",
            status,
            path: uploadPath
        });
    }

    if (status === 507) {
        throw new SyncError(message, {
            kind: "storage",
            action: "freeServerSpace",
            retry: "automatic",
            status
        });
    }

    if (status === 409) {
        throw new SyncError(message, {
            kind: "conflict",
            action: "rescan",
            retry: "automatic",
            status
        });
    }

    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw new SyncError(message, {
            kind: "protocol",
            action: "checkServer",
            retry: "manual",
            status
        });
    }

    throw new SyncError(message, {
        kind: "connectivity",
        action: "checkConnection",
        retry: "automatic",
        status
    });
}

async function checkedContent(
    version: DocumentVersion,
    bytes: Uint8Array
): Promise<Uint8Array> {
    if (
        version.contentSize !== undefined &&
        version.contentSize !== bytes.length
    ) {
        throw SyncError.protocol(
            "Incomplete document version. Please retry the download.",
            "automatic"
        );
    }

    if ((await hash(bytes)) !== version.contentHash) {
        throw SyncError.protocol(
            "The downloaded version does not match its saved digest.",
            "automatic"
        );
    }

    return bytes;
}

function contentPath({
    documentId,
    vaultUpdateId,
    stateTag
}: DocumentVersion): string {
    return `/documents/${documentId}/versions/${vaultUpdateId}/content?baseStateTag=${encodeURIComponent(stateTag)}`;
}
