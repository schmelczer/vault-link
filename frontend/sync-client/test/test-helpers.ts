import assert from "node:assert/strict";
import type { TextWithCursors } from "reconcile-text";
import {
    FileKind,
    type FileStat,
    type FileSystemOperations
} from "../src/file-operations/filesystem-operations";
import { hash, type FileSnapshot } from "../src/utils/content-utils";
import {
    createEmptySyncState,
    type ClientStore,
    type SyncState,
    getVaultKey,
    type MetadataPersistenceProvider,
    type StoredClient
} from "../src/persistence/store";
import type { FilePlan } from "../src/sync-operations/content";
import { SyncClient } from "../src/sync-client";
import { SUPPORTED_API_VERSION } from "../src/consts";
import { isInternalPath } from "../src/utils/portable-path";
import type { DocumentUpdateResponse } from "../src/services/types/DocumentUpdateResponse";
import type { PutDocument } from "../src/services/types/PutDocument";
import type { UploadStatus } from "../src/services/types/UploadStatus";
import type { VaultDocument } from "../src/services/types/VaultDocument";
import type { VaultSnapshot } from "../src/services/types/VaultSnapshot";

export type Boundary = (label: string) => void | Promise<void>;

type Entry = FileSnapshot | null;

export const bytes = (text: string): Uint8Array =>
    new TextEncoder().encode(text);

export class MemoryDisk implements FileSystemOperations {
    private readonly entries = new Map<string, Entry>([["", null]]);
    private readonly revs = new Map<string, number>();
    private nextRev = 1;

    public boundary: Boundary = (): void => undefined;

    public async stat(path: string): Promise<FileStat | undefined> {
        await this.boundary(`read:stat:${path}`);

        const entry = this.entries.get(path);
        if (entry === undefined) {
            return undefined;
        }

        if (entry === null) {
            return { kind: FileKind.Directory, size: 0 };
        }

        return {
            kind: FileKind.File,
            size: entry.content.length,
            fingerprint: `${entry.content.length}:${this.revs.get(path) ?? 0}`
        };
    }

    public async read(path: string): Promise<FileSnapshot | undefined> {
        await this.boundary(`read:snapshot:${path}`);

        const entry = this.entries.get(path);
        assert(entry !== null, `Cannot read directory: ${path}`);

        return entry ? structuredClone(entry) : undefined;
    }

    public async listFilesRecursively(root = ""): Promise<string[]> {
        await this.boundary(`read:list:${root}`);

        const files: string[] = [];

        for (const [path, entry] of this.entries) {
            if (path === "" || (root !== "" && !path.startsWith(`${root}/`))) {
                continue;
            }

            if (entry !== null) {
                files.push(path);
            }
        }

        return files.sort();
    }

    public async createDirectory(path: string): Promise<void> {
        await this.boundary(`before:mkdir:${path}`);

        const parts = path.split("/");

        for (let i = 1; i <= parts.length; i++) {
            const prefix = parts.slice(0, i).join("/");

            assert(
                !this.entries.has(prefix) || this.entries.get(prefix) === null,
                `File blocks directory: ${prefix}`
            );

            this.entries.set(prefix, null);
        }

        await this.boundary(`durable:mkdir:${path}`);
    }

    public async write(path: string, snapshot: FileSnapshot): Promise<void> {
        await this.boundary(`before:write:${path}`);

        assert(
            this.entries.get(path) !== null,
            `Cannot overwrite directory: ${path}`
        );

        this.entries.set(path, structuredClone(snapshot));
        this.revs.set(path, this.nextRev++);

        await this.boundary(`visible:write:${path}`);
        await this.boundary(`durable:write:${path}`);
    }

    public async atomicUpdateText(
        path: string,
        updater: (current: TextWithCursors) => TextWithCursors
    ): Promise<string> {
        await this.boundary(`before:write:${path}`);

        const existing = this.entries.get(path);

        assert(
            existing !== undefined && existing !== null,
            `Missing file: ${path}`
        );

        const updated = updater({
            text: new TextDecoder("utf-8", {
                fatal: true,
                ignoreBOM: true
            }).decode(existing.content),
            cursors: existing.cursors ?? []
        });

        this.entries.set(path, {
            content: new TextEncoder().encode(updated.text),
            cursors: updated.cursors
        });
        this.revs.set(path, this.nextRev++);

        await this.boundary(`visible:write:${path}`);
        await this.boundary(`durable:write:${path}`);

        return updated.text;
    }

    public async rename(from: string, to: string): Promise<void> {
        await this.boundary(`before:rename:${from}->${to}`);

        const source = this.entries.get(from);

        assert(
            source !== undefined && source !== null,
            `Missing source: ${from}`
        );
        assert(!this.entries.has(to), `Destination exists: ${to}`);

        this.entries.set(to, source);
        this.entries.delete(from);
        this.revs.delete(from);
        this.revs.set(to, this.nextRev++);

        await this.boundary(`visible:rename:${from}->${to}`);
        await this.boundary(`durable:rename:${from}->${to}`);
    }

    public async deleteFile(path: string): Promise<void> {
        await this.boundary(`before:unlink:${path}`);

        assert(
            this.entries.get(path) !== null,
            `Cannot delete directory: ${path}`
        );

        this.entries.delete(path);
        this.revs.delete(path);

        await this.boundary(`visible:unlink:${path}`);
        await this.boundary(`durable:unlink:${path}`);
    }

    public async removeEmptyDirectory(path: string): Promise<boolean> {
        if (this.entries.get(path) !== null) {
            return false;
        }

        const prefix = `${path}/`;

        for (const key of this.entries.keys()) {
            if (key.startsWith(prefix)) {
                return false;
            }
        }

        await this.boundary(`before:rmdir:${path}`);
        this.entries.delete(path);

        await this.boundary(`durable:rmdir:${path}`);
        return true;
    }

    public async userWrite(path: string, content: Uint8Array): Promise<void> {
        const parent = parentOf(path);

        if (parent !== "") {
            const parts = parent.split("/");

            for (let i = 1; i <= parts.length; i++) {
                const prefix = parts.slice(0, i).join("/");
                this.entries.set(prefix, null);
            }
        }

        this.entries.set(path, { content: content.slice() });
        this.revs.set(path, this.nextRev++);

        await Promise.resolve();
    }

    public async userRename(from: string, to: string): Promise<void> {
        const source = this.entries.get(from);

        assert(
            source !== undefined && source !== null,
            `Missing source: ${from}`
        );

        const parent = parentOf(to);

        if (parent !== "") {
            const parts = parent.split("/");

            for (let i = 1; i <= parts.length; i++) {
                const prefix = parts.slice(0, i).join("/");
                this.entries.set(prefix, null);
            }
        }

        this.entries.set(to, source);
        this.entries.delete(from);
        this.revs.delete(from);
        this.revs.set(to, this.nextRev++);

        await Promise.resolve();
    }

    public async userDelete(path: string): Promise<void> {
        this.entries.delete(path);
        this.revs.delete(path);

        await Promise.resolve();
    }

    public userFiles(): Map<string, Uint8Array> {
        const result = new Map<string, Uint8Array>();

        for (const [path, entry] of this.entries) {
            if (entry !== null && !isInternalPath(path)) {
                result.set(path, entry.content.slice());
            }
        }

        return result;
    }
}

export class MemoryPersistence implements MetadataPersistenceProvider {
    private data: StoredClient | undefined;

    public constructor(initial?: StoredClient) {
        this.data = initial ? structuredClone(initial) : undefined;
    }

    public boundary: Boundary = (): void => undefined;

    public snapshot(): StoredClient {
        return structuredClone(this.data ?? {});
    }

    public async load(): Promise<StoredClient | undefined> {
        await this.boundary("before:load");
        return this.data ? structuredClone(this.data) : undefined;
    }

    public async save(data: StoredClient): Promise<void> {
        await this.boundary("before:save");
        this.data = structuredClone(data);

        await this.boundary("durable:save");
    }
}

export interface FakeServerHandlers {
    getConfig?: (signal: AbortSignal) => Promise<Response | undefined>;

    getVaultSnapshot?: (
        ifNoneMatch: string | null,
        baseStateTag: string | null,
        signal: AbortSignal
    ) => Promise<VaultSnapshot | Response | undefined>;

    getUploadStatus?: (params: {
        documentId: string;
        requestId: string | null;
        baseStateTag: string | null;
    }) => Promise<UploadStatus>;

    getDocumentVersionContent?: (params: {
        documentId: string;
        vaultUpdateId: number;
        baseStateTag: string | null;
    }) => Promise<Uint8Array | Response>;

    putDocument?: (
        id: string,
        request: PutDocument & { content?: Uint8Array }
    ) => Promise<DocumentUpdateResponse>;
}

export interface ClientFixture {
    disk: MemoryDisk;
    persistence: MemoryPersistence;
    client: SyncClient;
    emitVaultChanged: (headEventId: number) => void;
    recreateClient: () => Promise<SyncClient>;
}

export function filePlan(
    fs: FileSystemOperations,
    store: ClientStore,
    result: SyncState,
    versions: Record<number, Uint8Array> = {}
): FilePlan {
    return {
        fs,
        store,
        result,
        excluded: new Set(),
        mergeableFileExtensions: ["md"],
        service: {
            getDocumentVersionContent: async ({
                vaultUpdateId
            }): Promise<Uint8Array> => {
                const content = versions[vaultUpdateId];

                assert.ok(
                    content,
                    `Unexpected download of version ${vaultUpdateId}`
                );

                return content;
            },
            streamDocument: async () =>
                assert.fail("Unexpected streamed download")
        }
    };
}

export function vaultDoc(
    documentId: string,
    path: string,
    version: number,
    text: string,
    contentVersion = version
): VaultDocument {
    return {
        documentId,
        path,
        version,
        contentVersion,
        contentSize: bytes(text).length,
        updatedDate: "2026-09-19T00:00:00Z",
        userId: "u",
        deviceId: "peer"
    };
}

export async function createClientFixture(
    initialFiles: Record<string, string>,
    handlers: FakeServerHandlers = {},
    customizeState?: (state: NonNullable<StoredClient["sync"]>) => void
): Promise<ClientFixture> {
    const disk = new MemoryDisk();
    const initialSettings = {
        remoteUri: "http://test",
        vaultName: "test",
        isSyncEnabled: true
    };
    const initial = createEmptySyncState(getVaultKey(initialSettings));

    initial.headEventId = 0;
    initial.stateTag = "0:empty";

    for (const [path, text] of Object.entries(initialFiles)) {
        const raw = bytes(text);
        await disk.userWrite(path, raw);

        const id = path.replace(/\.[^.]+$/u, "");

        initial.docs[id] = {
            path,
            observedHash: await hash(raw)
        };
    }

    customizeState?.(initial);

    const persistence = new MemoryPersistence({
        settings: initialSettings,
        sync: initial
    });

    let lastEventId = initial.headEventId ?? 0;
    let currentStateTag = initial.stateTag ?? "0:empty";
    const serverDocs = new Map<string, VaultDocument>();

    for (const [id, meta] of Object.entries(initial.remoteDocs)) {
        serverDocs.set(id, {
            documentId: id,
            path: meta.path,
            version: meta.version,
            contentVersion: meta.contentVersion,
            contentSize: meta.contentSize,
            updatedDate: "2026-09-19T00:00:00Z",
            userId: meta.userId,
            deviceId: "d"
        });
    }

    const sockets: { active?: SilentWebSocket } = {};

    class SilentWebSocket {
        public static OPEN = 1;
        public readyState: WebSocket["readyState"] = 1;
        public onopen: ((e: Event) => void) | null = null;
        public onclose: ((e: CloseEvent) => void) | null = null;
        public onmessage: ((e: MessageEvent<string>) => void) | null = null;
        public onerror: ((e: Event) => void) | null = null;

        public constructor() {
            sockets.active = this;
        }

        public send(): void {
            /* The fixture receives server notifications only. */
        }

        public close(): void {
            this.readyState = 3;
        }
    }

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const suffix = url.pathname.replace(/^\/vaults\/[^/]+/u, "");
        const headers = new Headers(init?.headers);

        if (suffix === "/config") {
            assert.ok(init?.signal);
            const response = await handlers.getConfig?.(init.signal);

            return (
                response ??
                Response.json({
                    supportedApiVersion: SUPPORTED_API_VERSION,
                    serverVersion: "test",
                    isAuthenticated: true,
                    mergeableFileExtensions: ["md", "txt"]
                })
            );
        }

        if (suffix === "/vault-snapshot") {
            const ifNoneMatch = headers.get("If-None-Match");

            if (handlers.getVaultSnapshot) {
                assert.ok(init?.signal);
                const result = await handlers.getVaultSnapshot(
                    ifNoneMatch,
                    url.searchParams.get("baseStateTag"),
                    init.signal
                );

                if (result instanceof Response) {
                    return result;
                }

                if (result === undefined) {
                    return new Response(null, { status: 304 });
                }

                return Response.json(result, {
                    headers: { ETag: `"${result.stateTag}"` }
                });
            }

            if (ifNoneMatch === `"${currentStateTag}"`) {
                return new Response(null, {
                    status: 304,
                    headers: { ETag: `"${currentStateTag}"` }
                });
            }

            const snapshot: VaultSnapshot = {
                headEventId: lastEventId,
                stateTag: currentStateTag,
                documents: [...serverDocs.values()]
            };

            return Response.json(snapshot, {
                headers: { ETag: `"${currentStateTag}"` }
            });
        }

        const statusMatch = /^\/documents\/([^/]+)\/upload-status$/u.exec(
            suffix
        );

        if (statusMatch) {
            const documentId = statusMatch[1] ?? "";
            const status = await handlers.getUploadStatus?.({
                documentId,
                requestId: url.searchParams.get("requestId"),
                baseStateTag: url.searchParams.get("baseStateTag")
            });

            return Response.json(
                status ?? {
                    version: null,
                    hasHistory: serverDocs.has(documentId)
                }
            );
        }

        if (suffix.endsWith("/history")) {
            return new Response("No recorded history", { status: 404 });
        }

        const contentMatch =
            /^\/documents\/([^/]+)\/versions\/(\d+)\/content$/u.exec(suffix);

        if (contentMatch) {
            const data = handlers.getDocumentVersionContent
                ? await handlers.getDocumentVersionContent({
                      documentId: contentMatch[1] ?? "",
                      vaultUpdateId: Number(contentMatch[2]),
                      baseStateTag: url.searchParams.get("baseStateTag")
                  })
                : new Uint8Array();

            return data instanceof Response
                ? data
                : new Response(new Uint8Array(data));
        }

        const putMatch = /^\/documents\/([^/]+)$/u.exec(suffix);

        if (putMatch) {
            const documentId = putMatch[1] ?? "";
            assert.ok(init?.body instanceof FormData);

            const metadata = init.body.get("metadata");
            const file = init.body.get("file");

            assert.ok(typeof metadata === "string");
            assert.ok(file === null || file instanceof File);
            assert.equal(init.body.has("sha256"), file !== null);

            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The fixture handles requests serialized by SyncService.
            const request = JSON.parse(metadata) as PutDocument;
            const body = {
                ...request,
                ...(file && {
                    content: new Uint8Array(await file.arrayBuffer())
                })
            };

            if (handlers.putDocument) {
                const reply = await handlers.putDocument(documentId, body);

                if (reply.type === "Accepted") {
                    serverDocs.set(documentId, reply.document);
                    lastEventId = reply.document.version;
                    currentStateTag = reply.stateTag;
                } else if (reply.type === "Deleted") {
                    serverDocs.delete(documentId);
                    lastEventId = reply.vaultUpdateId;
                    currentStateTag = reply.stateTag;
                }

                return Response.json(reply);
            }

            lastEventId++;
            currentStateTag = `${lastEventId}:h`;

            if (body.path === null) {
                serverDocs.delete(documentId);

                return Response.json({
                    type: "Deleted",
                    documentId,
                    vaultUpdateId: lastEventId,
                    stateTag: currentStateTag
                } satisfies DocumentUpdateResponse);
            }

            const existing = serverDocs.get(documentId);
            const doc: VaultDocument = {
                documentId,
                path: body.path,
                version: lastEventId,
                contentVersion:
                    body.content !== undefined
                        ? lastEventId
                        : (existing?.contentVersion ?? lastEventId),
                contentSize: existing?.contentSize ?? 0,
                updatedDate: "2026-09-19T00:00:00Z",
                userId: "u",
                deviceId: "d"
            };

            serverDocs.set(documentId, doc);

            return Response.json({
                type: "Accepted",
                document: doc,
                stateTag: currentStateTag
            } satisfies DocumentUpdateResponse);
        }

        throw new Error(`Unexpected URL: ${url.toString()}`);
    };

    const create = async (): Promise<SyncClient> =>
        SyncClient.create({
            fs: disk,
            persistence,
            fetch: fakeFetch,
            webSocket: SilentWebSocket
        });

    const fixture: ClientFixture = {
        disk,
        persistence,
        client: await create(),
        emitVaultChanged: (headEventId: number): void => {
            sockets.active?.onmessage?.(
                new MessageEvent("message", {
                    data: JSON.stringify({ type: "vaultChanged", headEventId })
                })
            );
        },
        recreateClient: async (): Promise<SyncClient> => {
            fixture.client = await create();
            return fixture.client;
        }
    };

    return fixture;
}

const parentOf = (path: string): string =>
    path.split("/").slice(0, -1).join("/");
