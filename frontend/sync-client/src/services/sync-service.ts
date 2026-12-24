import { toHashedSnapshot, type HashedSnapshot } from "../utils/content-utils";
import type { UploadSource } from "../file-operations/streams";
import { systemClock, type SyncClock } from "./clock";
import { MIN_STREAMING_TIMEOUT_MS, SUPPORTED_API_VERSION } from "../consts";
import type { DocumentId, VaultUpdateId } from "../persistence/state";
import { getVaultUrl, type SyncSettings } from "../persistence/settings";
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

export type DocumentVersion = Pick<
    DocumentVersionWithoutContent,
    "documentId" | "vaultUpdateId" | "stateTag"
>;

export class ContentLimitExceeded extends Error {}

interface RequestOptions {
    body?: DocumentBody;
    consume?: (chunk: Uint8Array) => void;
    signal?: AbortSignal | undefined;
    headers?: Record<string, string>;
    sessionBound?: boolean;
    allowNotModified?: boolean;
}

export class SyncService {
    public session = AbortSignal.abort(new SyncResetError());
    private cachedConfig: Promise<ServerConfigResponse> | undefined;

    // The settings UI can report a failed attempt even after the cache is
    // cleared for the next retry. Standalone probes never overwrite it.
    private lastSessionConfig: Promise<ServerConfigResponse> | undefined;

    public constructor(
        private readonly deviceId: string,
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
            this.lastSessionConfig = pending;
        }

        return this.cachedConfig;
    }

    public async checkConnection({ useSession = false } = {}): Promise<{
        isSuccessful: boolean;
        message: string;
    }> {
        try {
            const session = useSession ? this.lastSessionConfig : undefined;
            const result = await (session ?? this.fetchConfig(false));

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

        return this.request(
            `/vault-snapshot${query}`,
            {
                headers:
                    ifNoneMatch === undefined
                        ? {}
                        : { "If-None-Match": `"${ifNoneMatch}"` },
                allowNotModified: true
            },
            async (response) =>
                response.status === 304
                    ? undefined
                    : readJson<VaultSnapshot>(response)
        );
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

        return this.json(`/documents/${id}`, {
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

        return this.json(
            `/documents/${documentId}/history?${query.toString()}`
        );
    }

    public async getUploadStatus(
        documentId: DocumentId,
        requestId: string,
        baseStateTag: string
    ): Promise<UploadStatus> {
        const query = new URLSearchParams({ requestId, baseStateTag });

        return this.json(
            `/documents/${documentId}/upload-status?${query.toString()}`
        );
    }

    public async streamDocument(
        version: DocumentVersion,
        consume: (chunk: Uint8Array) => void,
        signal?: AbortSignal
    ): Promise<void> {
        return this.request(
            contentPath(version),
            {
                signal,
                consume
            },
            async () => undefined
        );
    }

    public async getDocumentVersionContent(
        version: DocumentVersion,
        {
            signal,
            limit
        }: { signal?: AbortSignal | undefined; limit?: number } = {}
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

        return this.request(
            contentPath(version),
            {
                signal
            },
            async (response) => new Uint8Array(await response.arrayBuffer())
        );
    }

    private async fetchConfig(
        sessionBound: boolean
    ): Promise<ServerConfigResponse> {
        const config = await this.json<ServerConfigResponse>("/config", {
            sessionBound
        });
        validateServerConfig(config);
        return config;
    }

    private async json<T>(
        path: string,
        options: RequestOptions = {}
    ): Promise<T> {
        return this.request(path, options, readJson<T>);
    }

    private async request<T>(
        path: string,
        {
            body,
            consume,
            headers,
            signal: callerSignal,
            sessionBound = true,
            allowNotModified = false
        }: RequestOptions,
        decode: (response: HttpReply) => Promise<T>
    ): Promise<T> {
        const settings = this.getSettings();
        const { token, requestTimeoutMs } = settings;
        const url = getVaultUrl(settings) + path;

        const timeout = this.clock.timeoutSignal(
            (body?.file && "pump" in body.file) || consume
                ? Math.max(requestTimeoutMs, MIN_STREAMING_TIMEOUT_MS)
                : requestTimeoutMs
        );
        const signals = [timeout];

        if (sessionBound) {
            signals.push(this.session);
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

            if (
                !response.ok &&
                !(allowNotModified && response.status === 304)
            ) {
                await throwResponseError(response);
            }

            return await decode(response);
        } finally {
            // A pause or deadline takes precedence even if the transport ignored the signal.
            signal.throwIfAborted();
        }
    }
}

export function fetchTransport(
    fetch: typeof globalThis.fetch = globalThis.fetch.bind(globalThis)
): HttpTransport {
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

async function throwResponseError(response: HttpReply): Promise<never> {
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

async function readJson<T>(response: HttpReply): Promise<T> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Endpoints supply their generated protocol type.
    return response.json() as Promise<T>;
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

function contentPath({
    documentId,
    vaultUpdateId,
    stateTag
}: DocumentVersion): string {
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
