import { bytesToBase64 } from "byte-base64";
import { hash } from "../utils/content-utils";
import type { UploadSource } from "../file-operations/streams";
import { systemClock, type SyncClock } from "./clock";
import { SUPPORTED_API_VERSION } from "../consts";
import type {
    DocumentId,
    SyncSettings,
    VaultUpdateId
} from "../persistence/store";
import type { DocumentUpdateResponse } from "./types/DocumentUpdateResponse";
import type { DocumentVersionWithoutContent } from "./types/DocumentVersionWithoutContent";
import type { PutDocument } from "./types/PutDocument";
import type { ServerConfigResponse } from "./types/ServerConfigResponse";
import type { VaultSnapshot } from "./types/VaultSnapshot";
import {
    AuthenticationError,
    PermanentSyncError,
    ServerVersionMismatchError,
    SyncResetError
} from "../errors/errors";

type HttpReply = Pick<
    Response,
    "status" | "ok" | "json" | "text" | "arrayBuffer"
>;

export type HttpTransport = (
    url: string,
    options: {
        headers: Record<string, string>;
        signal: AbortSignal;
        body: Uint8Array<ArrayBuffer> | UploadSource | undefined;
        consume: ((chunk: Uint8Array) => void) | undefined;
    }
) => Promise<HttpReply>;

type Version = Pick<
    DocumentVersionWithoutContent,
    "documentId" | "vaultUpdateId" | "stateTag"
>;

export class ContentLimitExceeded extends Error {}

interface RequestOptions<T> {
    body?: UploadSource | Uint8Array<ArrayBuffer>;
    consume?: (chunk: Uint8Array) => void;
    signal?: AbortSignal | undefined;
    headers?: Record<string, string>;
    sessionBound?: boolean;
    decode?: (response: HttpReply) => Promise<T>;
}

export class SyncService {
    private readonly transport: HttpTransport;
    private session = new AbortController();
    private cachedConfig: Promise<ServerConfigResponse> | undefined;

    public constructor(
        private readonly deviceId: string,
        private readonly getSettings: () => SyncSettings,
        fetchImplementation?: typeof fetch,
        private readonly clock: SyncClock = systemClock,
        transport?: HttpTransport
    ) {
        this.transport =
            transport ??
            browserTransport(
                fetchImplementation ?? globalThis.fetch.bind(globalThis)
            );
        this.pause();
    }

    public pause(): void {
        this.session.abort(new SyncResetError());
    }

    public resume(): void {
        this.session = new AbortController();
    }

    public resetConfig(): void {
        this.cachedConfig = undefined;
    }

    public async getConfig(): Promise<ServerConfigResponse> {
        if (!this.cachedConfig) {
            const pending = this.request<ServerConfigResponse>("/config")
                .then((config) => {
                    validateServerConfig(config);
                    return config;
                })
                .catch((error: unknown) => {
                    if (this.cachedConfig === pending) {
                        this.cachedConfig = undefined;
                    }

                    throw error;
                });

            this.cachedConfig = pending;
        }

        return this.cachedConfig;
    }

    public async checkConnection(): Promise<{
        isSuccessful: boolean;
        message: string;
    }> {
        try {
            const result = await this.request<ServerConfigResponse>("/config", {
                sessionBound: false
            });
            validateServerConfig(result);

            return {
                isSuccessful: true,
                message: `Successfully connected to server (version: ${result.serverVersion}) and authenticated`
            };
        } catch (error) {
            return {
                isSuccessful: false,
                message: `Failed to connect to server: ${error}`
            };
        }
    }

    public async getVaultSnapshot(
        ifNoneMatch?: string,
        baseStateTag = ifNoneMatch
    ): Promise<VaultSnapshot | undefined> {
        const query =
            baseStateTag === undefined
                ? ""
                : `?baseStateTag=${encodeURIComponent(baseStateTag)}`;

        return this.request<VaultSnapshot>(`/vault-snapshot${query}`, {
            headers:
                ifNoneMatch === undefined
                    ? {}
                    : { "If-None-Match": `"${ifNoneMatch}"` },
            allowNotModified: true
        });
    }

    public async putDocument(
        id: DocumentId,
        metadata: PutDocument,
        content?: Uint8Array | UploadSource
    ): Promise<DocumentUpdateResponse> {
        const digest =
            content instanceof Uint8Array ? await hash(content) : content?.hash;

        return this.request(`/documents/${id}`, {
            body:
                content instanceof Uint8Array
                    ? new Uint8Array(content)
                    : (content ?? new Uint8Array()),
            headers: {
                "Content-Type": "application/octet-stream",
                "VaultLink-Metadata": bytesToBase64(
                    new TextEncoder().encode(JSON.stringify(metadata))
                ),
                ...(digest !== undefined && { "VaultLink-SHA256": digest })
            }
        });
    }

    public async getDocumentHistory(
        documentId: DocumentId,
        pageSize: number,
        before?: VaultUpdateId
    ): Promise<DocumentVersionWithoutContent[]> {
        const query = new URLSearchParams({ page_size: String(pageSize) });

        if (before !== undefined) {
            query.set("before", String(before));
        }

        return this.request(
            `/documents/${documentId}/history?${query.toString()}`
        );
    }

    public async firstContentAfter(
        documentId: DocumentId,
        after: VaultUpdateId,
        baseStateTag: string
    ): Promise<VaultUpdateId | null> {
        const query = new URLSearchParams({
            after: String(after),
            baseStateTag
        });

        return this.request(
            `/documents/${documentId}/history/first?${query.toString()}`
        );
    }

    public async streamDocument(
        version: Version,
        consume: (chunk: Uint8Array) => void,
        signal?: AbortSignal
    ): Promise<void> {
        return this.request(contentPath(version), {
            signal,
            consume,
            decode: async () => undefined
        });
    }

    public async getDocumentVersionContent(
        version: Version,
        signal?: AbortSignal,
        limit?: number
    ): Promise<Uint8Array> {
        if (limit !== undefined) {
            const bytes = new Uint8Array(limit);
            let size = 0;

            await this.streamDocument(
                version,
                (chunk) => {
                    if (chunk.length > limit - size) {
                        throw new ContentLimitExceeded();
                    }

                    bytes.set(chunk, size);
                    size += chunk.length;
                },
                signal
            );

            return bytes.subarray(0, size);
        }

        return this.request(contentPath(version), {
            signal,
            decode: async (response) =>
                new Uint8Array(await response.arrayBuffer())
        });
    }

    private request<T>(
        path: string,
        options: RequestOptions<T> & { allowNotModified: true }
    ): Promise<T | undefined>;

    private request<T>(path: string, options?: RequestOptions<T>): Promise<T>;
    private async request<T>(
        path: string,
        {
            body,
            consume,
            headers,
            signal: callerSignal,
            sessionBound = true,
            allowNotModified = false,
            decode = async (response): Promise<T> =>
                // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Endpoint methods supply the generated protocol response type.
                response.json() as Promise<T>
        }: RequestOptions<T> & { allowNotModified?: boolean } = {}
    ): Promise<T | undefined> {
        const { remoteUri, vaultName, token, requestTimeoutMs } =
            this.getSettings();
        const url = `${remoteUri.replace(/\/$/u, "")}/vaults/${encodeURIComponent(vaultName)}${path}`;
        const timeout = this.clock.timeoutSignal(
            (body && "pump" in body) || consume
                ? Math.max(requestTimeoutMs, 30 * 60_000)
                : requestTimeoutMs
        );
        const signals = [timeout];

        if (sessionBound) {
            signals.push(this.session.signal);
        }

        if (callerSignal) {
            signals.push(callerSignal);
        }

        const signal = AbortSignal.any(signals);

        signal.throwIfAborted();

        try {
            const response = await this.transport(url, {
                headers: {
                    ...headers,
                    Authorization: `Bearer ${token}`,
                    "Device-Id": this.deviceId
                },
                signal,
                body,
                consume
            });

            signal.throwIfAborted();

            if (allowNotModified && response.status === 304) {
                return undefined;
            }

            if (!response.ok) {
                const text = await response.text().catch(() => "");
                const message = `HTTP ${response.status}: ${text}`;

                if (response.status === 401 || response.status === 403) {
                    throw new AuthenticationError(message);
                }

                if (
                    response.status >= 400 &&
                    response.status < 500 &&
                    // A restored history invalidates the read. Retry from a fresh snapshot.
                    response.status !== 409 &&
                    response.status !== 408 &&
                    response.status !== 429
                ) {
                    throw new PermanentSyncError(message, {
                        status: response.status
                    });
                }

                throw new Error(message);
            }

            return await decode(response);
        } finally {
            // A pause or deadline takes precedence even if the transport ignored the signal.
            signal.throwIfAborted();
        }
    }
}

function browserTransport(fetch: typeof globalThis.fetch): HttpTransport {
    return async (url, { headers, signal, body, consume }) => {
        if (body && "pump" in body) {
            throw new Error(
                "Streamed files require a streaming HTTP transport"
            );
        }

        const response = await fetch(url, {
            ...(body === undefined
                ? { method: "GET" }
                : { method: "PUT", body }),
            signal,
            headers
        });

        if (response.ok && consume && response.body) {
            const reader = response.body.getReader();

            try {
                for (;;) {
                    const { value, done } = await reader.read();

                    if (done) {
                        break;
                    }

                    consume(value);
                }
            } finally {
                await reader.cancel().catch(() => undefined);
            }
        }

        return response;
    };
}

function contentPath({ documentId, vaultUpdateId, stateTag }: Version): string {
    return `/documents/${documentId}/versions/${vaultUpdateId}/content?baseStateTag=${encodeURIComponent(stateTag)}`;
}

function validateServerConfig(config: ServerConfigResponse): void {
    if (config.supportedApiVersion !== SUPPORTED_API_VERSION) {
        throw new ServerVersionMismatchError(
            `Unsupported API version. The server uses v${config.supportedApiVersion} and this client requires v${SUPPORTED_API_VERSION}. Use matching builds.`
        );
    }

    if (!config.isAuthenticated) {
        throw new AuthenticationError(
            "Failed to authenticate with the sync-server"
        );
    }
}
