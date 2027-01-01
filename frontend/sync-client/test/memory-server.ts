import { parseStateTag, parseVaultUpdateId } from "../src/domain";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
    createEmptySyncState,
    type SyncSnapshot
} from "../src/persistence/state";
import type { HttpTransport } from "../src/services/http-transport";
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

    resolveUpload?: (params: {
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

    afterPut?: (reply: DocumentUpdateResponse, content?: Uint8Array) => void;

    putDocument?: (
        id: string,
        request: PutDocument & { content?: Uint8Array }
    ) => Promise<DocumentUpdateResponse>;
}

// Script exceptional responses directly. The ordinary path keeps a versioned
// manifest and enforces the same parent-version checks as the real server.
export function memoryServer(
    initial: SyncSnapshot = createEmptySyncState("test"),
    handlers: FakeServerHandlers = {}
): HttpTransport {
    let lastEventId: number = initial.headEventId ?? parseVaultUpdateId(0);
    let currentStateTag: string = initial.stateTag ?? parseStateTag("0:empty");
    const serverDocs = new Map<string, VaultDocument>();
    const firstVersion = new Map<string, number>();
    const cancelled = new Set<string>();
    const receipts = new Map<string, number>();
    const checkpoints = new Map([
        ["0:empty", 0],
        [currentStateTag, lastEventId]
    ]);

    for (const [id, meta] of Object.entries(initial.remoteDocs)) {
        rememberDocument({
            documentId: id,
            path: meta.path,
            version: meta.version,
            contentVersion: meta.contentVersion,
            contentSize: meta.contentSize,
            contentHash: meta.contentHash,
            updatedDate: "2026-09-19T00:00:00Z",
            userId: meta.userId,
            deviceId: "d"
        });
    }

    function rememberDocument(doc: VaultDocument): void {
        serverDocs.set(doc.documentId, doc);
        if (!firstVersion.has(doc.documentId)) {
            firstVersion.set(doc.documentId, doc.contentVersion);
        }
    }

    function put(
        id: string,
        request: PutDocument & { content?: Uint8Array }
    ): DocumentUpdateResponse {
        const existing = serverDocs.get(id);
        const { path, parentVersionId, content } = request;

        if (
            cancelled.has(request.requestId) ||
            (existing?.version ?? null) !== parentVersionId ||
            (!existing && firstVersion.has(id))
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

        const data = content
            ? {
                  contentVersion: version,
                  contentSize: content.length,
                  contentHash: createHash("sha256")
                      .update(content)
                      .digest("hex")
              }
            : existing;
        assert(data, "New documents require content");

        return {
            type: "Accepted",
            stateTag,
            document: {
                documentId: id,
                path,
                version,
                contentVersion: data.contentVersion,
                contentSize: data.contentSize,
                contentHash: data.contentHash,
                updatedDate: "2026-09-19T00:00:00Z",
                userId: "u",
                deviceId: request.deviceId
            }
        };
    }

    async function snapshotResponse(
        tag: string | null,
        baseStateTag: string | null,
        signal: AbortSignal
    ): Promise<Response> {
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

            if (
                result.historyReset === true ||
                result.headEventId < lastEventId ||
                (result.headEventId === lastEventId &&
                    result.stateTag !== currentStateTag)
            ) {
                firstVersion.clear();
                receipts.clear();
                cancelled.clear();
                checkpoints.clear();
                checkpoints.set("0:empty", 0);
            }

            lastEventId = result.headEventId;
            currentStateTag = result.stateTag;
            checkpoints.set(currentStateTag, lastEventId);
            serverDocs.clear();

            for (const doc of result.documents) {
                rememberDocument(doc);
            }

            return Response.json({
                ...(baseStateTag !== null && { historyReset: false }),
                ...result
            });
        }

        return tag === '"' + currentStateTag + '"'
            ? new Response(null, { status: 304 })
            : Response.json({
                  ...(baseStateTag !== null && {
                      historyReset: !checkpoints.has(baseStateTag)
                  }),
                  headEventId: lastEventId,
                  stateTag: currentStateTag,
                  documents: [...serverDocs.values()]
              } satisfies VaultSnapshot);
    }

    return async (input, { method, signal, body, headers, consume }) => {
        const { pathname, searchParams } = new URL(input);
        const [, , , route, id, operation, version] = pathname.split("/");
        const baseStateTag = searchParams.get("baseStateTag");

        if (route === "config") {
            return (
                (await handlers.getConfig?.(signal)) ??
                Response.json({
                    cursorHeartbeatMs: 15_000,
                    supportedApiVersion: SUPPORTED_API_VERSION,
                    serverVersion: "test",
                    isAuthenticated: true,
                    mergeableFileExtensions: ["md", "txt"]
                })
            );
        }

        if (route === "vault-snapshot") {
            return snapshotResponse(
                headers["If-None-Match"] ?? null,
                baseStateTag,
                signal
            );
        }

        assert(route === "documents" && id !== undefined, input);

        if (operation === "upload-status") {
            assert.equal(method, "POST");
            const requestId = searchParams.get("requestId");
            assert(requestId !== null);

            if (handlers.resolveUpload) {
                return Response.json(
                    await handlers.resolveUpload({
                        documentId: id,
                        requestId,
                        baseStateTag
                    })
                );
            }

            const through = checkpoints.get(baseStateTag ?? "");
            if (through === undefined) {
                return Response.json(
                    {
                        errorType: "HistoryReset",
                        message: "Refresh the vault snapshot."
                    },
                    { status: 409 }
                );
            }

            const written = receipts.get(id + "/" + requestId);
            const first = firstVersion.get(id);
            if (written === undefined) {
                cancelled.add(requestId);
            } else if (written > through) {
                return new Response(null, { status: 204 });
            }

            return Response.json({
                version: written ?? null,
                hasHistory: first !== undefined && first <= through
            } satisfies UploadStatus);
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
                rememberDocument(result.document);
                lastEventId = result.document.version;
            } else {
                serverDocs.delete(id);
                lastEventId = result.vaultUpdateId;
            }

            receipts.set(id + "/" + request.requestId, lastEventId);
            currentStateTag = result.stateTag;
            checkpoints.set(currentStateTag, lastEventId);
        }

        handlers.afterPut?.(result, request.content);

        return Response.json(result);
    };
}
