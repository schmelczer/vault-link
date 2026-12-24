import assert from "node:assert/strict";
import type { SyncSnapshot } from "../src/persistence/state";
import type { HttpTransport } from "../src/services/sync-service";
import { SUPPORTED_API_VERSION } from "../src/consts";
import { pathsConflict } from "../src/utils/portable-path";
import type { DocumentUpdateResponse } from "../src/services/types/DocumentUpdateResponse";
import type { PutDocument } from "../src/services/types/PutDocument";
import type { UploadStatus } from "../src/services/types/UploadStatus";
import type { VaultDocument } from "../src/services/types/VaultDocument";
import type { VaultSnapshot } from "../src/services/types/VaultSnapshot";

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

    observePut?: (id: string, request: PutDocument) => void;

    putDocument?: (
        id: string,
        request: PutDocument & { content?: Uint8Array }
    ) => Promise<DocumentUpdateResponse>;
}

// Script exceptional responses directly. The ordinary path keeps a versioned
// manifest and enforces the same parent-version checks as the real server.
export function memoryServer(
    initial: SyncSnapshot,
    handlers: FakeServerHandlers = {}
): HttpTransport {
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

    const history = new Set(serverDocs.keys());
    const receipts = new Map<string, number>();

    function put(
        id: string,
        request: PutDocument & { content?: Uint8Array }
    ): DocumentUpdateResponse {
        const existing = serverDocs.get(id);
        const { path, parentVersionId, content } = request;

        if (
            (existing?.version ?? null) !== parentVersionId ||
            (!existing && history.has(id))
        ) {
            return { type: "Conflict", headEventId: lastEventId };
        }

        const version = lastEventId + 1;
        const stateTag = version + ":h";

        if (path === null) {
            assert(existing);
            return {
                type: "Deleted",
                documentId: id,
                vaultUpdateId: version,
                stateTag
            };
        }

        for (const [otherId, other] of serverDocs) {
            if (otherId !== id && pathsConflict(path, other.path)) {
                return { type: "Conflict", headEventId: lastEventId };
            }
        }

        assert(existing ?? content);
        return {
            type: "Accepted",
            stateTag,
            document: {
                documentId: id,
                path,
                version,
                contentVersion:
                    content || !existing ? version : existing.contentVersion,
                contentSize: content?.length ?? existing?.contentSize ?? 0,
                updatedDate: "2026-09-19T00:00:00Z",
                userId: "u",
                deviceId: request.deviceId
            }
        };
    }

    return async (input, { signal, body, headers, consume }) => {
        const { pathname, searchParams } = new URL(input);
        const [, , , route, id, operation, version] = pathname.split("/");
        const baseStateTag = searchParams.get("baseStateTag");

        if (route === "config") {
            return (
                (await handlers.getConfig?.(signal)) ??
                Response.json({
                    supportedApiVersion: SUPPORTED_API_VERSION,
                    serverVersion: "test",
                    isAuthenticated: true,
                    mergeableFileExtensions: ["md", "txt"]
                })
            );
        }

        if (route === "vault-snapshot") {
            const tag = headers["If-None-Match"] ?? null;

            if (handlers.getVaultSnapshot) {
                const result = await handlers.getVaultSnapshot(
                    tag,
                    baseStateTag,
                    signal
                );

                if (result instanceof Response) {
                    return result;
                }

                if (!result) {
                    return new Response(null, { status: 304 });
                }

                lastEventId = result.headEventId;
                currentStateTag = result.stateTag;
                serverDocs.clear();

                for (const doc of result.documents) {
                    serverDocs.set(doc.documentId, doc);
                    history.add(doc.documentId);
                }

                return Response.json(result);
            }

            return tag === '"' + currentStateTag + '"'
                ? new Response(null, { status: 304 })
                : Response.json({
                      headEventId: lastEventId,
                      stateTag: currentStateTag,
                      documents: [...serverDocs.values()]
                  } satisfies VaultSnapshot);
        }

        assert(route === "documents" && id !== undefined, input);

        if (operation === "upload-status") {
            const requestId = searchParams.get("requestId");

            return Response.json(
                (await handlers.getUploadStatus?.({
                    documentId: id,
                    requestId,
                    baseStateTag
                })) ??
                    ({
                        version: receipts.get(id + "/" + requestId) ?? null,
                        hasHistory: history.has(id)
                    } satisfies UploadStatus)
            );
        }

        if (operation === "history") {
            return new Response("No recorded history", { status: 404 });
        }

        if (operation === "versions") {
            assert(
                handlers.getDocumentVersionContent,
                "Unexpected download of " + input
            );
            const data = await handlers.getDocumentVersionContent({
                documentId: id,
                vaultUpdateId: Number(version),
                baseStateTag
            });

            if (data instanceof Response) {
                return data;
            }

            consume?.(data);
            return new Response(new Uint8Array(data));
        }

        assert(
            body &&
                operation === undefined &&
                (!body.file || !("pump" in body.file)),
            input
        );
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- SyncService encoded this request.
        const metadata = JSON.parse(body.metadata) as PutDocument;
        handlers.observePut?.(id, metadata);

        const request = {
            ...metadata,
            ...(body.file && { content: body.file.content })
        };
        const result = await (handlers.putDocument ?? put)(id, request);

        if (result.type !== "Conflict") {
            if (result.type === "Accepted") {
                serverDocs.set(id, result.document);
                lastEventId = result.document.version;
            } else {
                serverDocs.delete(id);
                lastEventId = result.vaultUpdateId;
            }

            currentStateTag = result.stateTag;
            history.add(id);
            receipts.set(id + "/" + request.requestId, lastEventId);
        }

        return Response.json(result);
    };
}
