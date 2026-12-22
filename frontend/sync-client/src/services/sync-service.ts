import { toHashedSnapshot, type HashedSnapshot } from "../utils/content-utils";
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
import type { UploadStatus } from "./types/UploadStatus";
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

export interface DocumentBody {
    metadata: string;
    file: UploadSource | HashedSnapshot | undefined;
}

export type HttpTransport = (
    url: string,
    options: {
        headers: Record<string, string>;
        signal: AbortSignal;
        body: DocumentBody | undefined;
        consume: ((chunk: Uint8Array) => void) | undefined;
    }
) => Promise<HttpReply>;

type Version = Pick<
    DocumentVersionWithoutContent,
    "documentId" | "vaultUpdateId" | "stateTag"
>;

export class ContentLimitExceeded extends Error {}

interface RequestOptions<T> {
    body?: DocumentBody;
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

    public async checkConnection(config = this.fetchConfig(false)): Promise<{
        isSuccessful: boolean;
        message: string;
    }> {
        try {
            const result = await config;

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
        metadata: Omit<PutDocument, "deviceId">,
        content?: DocumentBody["file"] | Uint8Array
    ): Promise<DocumentUpdateResponse> {
        const upload: PutDocument = { ...metadata, deviceId: this.deviceId };
        const file =
            content instanceof Uint8Array
                ? await toHashedSnapshot({ content })
                : content;

        return this.request(`/documents/${id}`, {
            body: { metadata: JSON.stringify(upload), file }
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

    public async getUploadStatus(
        documentId: DocumentId,
        requestId: string,
        baseStateTag: string
    ): Promise<UploadStatus> {
        const query = new URLSearchParams({ requestId, baseStateTag });

        return this.request(
            `/documents/${documentId}/upload-status?${query.toString()}`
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

    private async fetchConfig(
        sessionBound: boolean
    ): Promise<ServerConfigResponse> {
        const config = await this.request<ServerConfigResponse>("/config", {
            sessionBound
        });
        validateServerConfig(config);
        return config;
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
            (body?.file && "pump" in body.file) || consume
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
                    Authorization: `Bearer ${token}`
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
    // WebKit can drop the file bytes from a delayed PUT if the form is collected.
    const pendingUploads = new Set<FormData>();

    return async (url, { headers, signal, body, consume }) => {
        if (body) {
            const form = documentForm(body);
            pendingUploads.add(form);

            try {
                return await fetch(url, {
                    method: "PUT",
                    body: form,
                    signal,
                    headers
                });
            } finally {
                pendingUploads.delete(form);
            }
        }

        const response = await fetch(url, { method: "GET", signal, headers });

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

function documentForm({ metadata, file }: DocumentBody): FormData {
    const form = new FormData();
    form.set("metadata", metadata);

    if (file) {
        if ("pump" in file) {
            throw new Error(
                "Streamed files require a streaming HTTP transport"
            );
        }

        form.set("sha256", file.hash);
        form.set("file", new Blob([file.content]), "file");
    }

    return form;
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
