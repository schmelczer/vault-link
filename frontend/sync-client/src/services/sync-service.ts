import { bytesToBase64 } from "byte-base64";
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

interface RequestOptions<T> {
    signal?: AbortSignal | undefined;
    body?: PutDocument;
    headers?: Record<string, string>;
    sessionBound?: boolean;
    decode?: (response: Response) => Promise<T>;
}

export class SyncService {
    private readonly fetchImplementation: typeof fetch;
    private session = new AbortController();
    private cachedConfig: Promise<ServerConfigResponse> | undefined;

    public constructor(
        private readonly deviceId: string,
        private readonly getSettings: () => SyncSettings,
        fetchImplementation?: typeof fetch,
        private readonly clock: SyncClock = systemClock
    ) {
        this.fetchImplementation =
            fetchImplementation ?? globalThis.fetch.bind(globalThis);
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
        request: Omit<PutDocument, "content">,
        content?: Uint8Array
    ): Promise<DocumentUpdateResponse> {
        const body =
            content === undefined
                ? request
                : { ...request, content: bytesToBase64(content) };
        return this.request(`/documents/${id}`, { body });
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

    public async getDocumentVersionContent(
        {
            documentId,
            vaultUpdateId,
            stateTag
        }: Pick<
            DocumentVersionWithoutContent,
            "documentId" | "vaultUpdateId" | "stateTag"
        >,
        signal?: AbortSignal
    ): Promise<Uint8Array> {
        return this.request(
            `/documents/${documentId}/versions/${vaultUpdateId}/content?baseStateTag=${encodeURIComponent(stateTag)}`,
            {
                signal,
                decode: async (response) =>
                    new Uint8Array(await response.arrayBuffer())
            }
        );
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
        const timeout = this.clock.timeoutSignal(requestTimeoutMs);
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
            const response = await this.fetchImplementation(url, {
                ...(body === undefined
                    ? { method: "GET" }
                    : { method: "PUT", body: JSON.stringify(body) }),
                signal,
                headers: {
                    ...headers,
                    Authorization: `Bearer ${token}`,
                    "Device-Id": this.deviceId,
                    "Content-Type": "application/json"
                }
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
