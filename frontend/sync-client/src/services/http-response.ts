import { SUPPORTED_API_VERSION } from "../consts";
import {
    isContentHash,
    isDeviceId,
    matchesEvent,
    type DeviceId,
    isDocumentId,
    isRelativePath,
    isVaultUpdateId,
    type ContentHash,
    type DocumentId,
    type RelativePath,
    type StateTag,
    type VaultUpdateId
} from "../domain";
import { SyncError } from "../errors/errors";
import type { DeletedDocument as WireDeletion } from "./types/DeletedDocument";
import type { DocumentUpdateResponse as WireUpdate } from "./types/DocumentUpdateResponse";
import type { HistoryVersion as WireVersion } from "./types/HistoryVersion";
import type { ServerConfigResponse } from "./types/ServerConfigResponse";
import type { TrashPage as WireTrash } from "./types/TrashPage";
import type { UploadStatus as WireStatus } from "./types/UploadStatus";
import type { VaultDocument as WireDocument } from "./types/VaultDocument";
import type { VaultSnapshot as WireSnapshot } from "./types/VaultSnapshot";

export interface VaultDocument extends WireDocument {
    deviceId: DeviceId;
    documentId: DocumentId;
    path: RelativePath;
    version: VaultUpdateId;
    contentVersion: VaultUpdateId;
    contentHash: ContentHash;
}

export interface VaultSnapshot extends WireSnapshot {
    headEventId: VaultUpdateId;
    stateTag: StateTag;
    documents: VaultDocument[];
}

export type DocumentUpdateResponse = WireUpdate &
    (
        | { type: "Accepted"; document: VaultDocument; stateTag: StateTag }
        | {
              type: "Deleted";
              documentId: DocumentId;
              vaultUpdateId: VaultUpdateId;
              stateTag: StateTag;
          }
        | { type: "Conflict"; headEventId: VaultUpdateId }
    );

export interface UploadStatus extends WireStatus {
    version: VaultUpdateId | null;
}

export interface HistoryVersion extends WireVersion {
    deviceId: DeviceId;
    documentId: DocumentId;
    vaultUpdateId: VaultUpdateId;
    stateTag: StateTag;
    contentHash: ContentHash;
}

export interface DeletedDocument extends WireDeletion {
    deviceId: DeviceId;
    documentId: DocumentId;
    path: RelativePath;
    contentVersion: VaultUpdateId;
    deletedVersion: VaultUpdateId;
    stateTag: StateTag;
}

export interface TrashPage extends WireTrash {
    documents: DeletedDocument[];
    nextBefore: VaultUpdateId | null;
}

export function serverConfig(value: unknown): ServerConfigResponse {
    const config = record(value);
    const {
        supportedApiVersion,
        isAuthenticated,
        serverVersion,
        mergeableFileExtensions,
        cursorHeartbeatMs
    } = config;

    if (!count(supportedApiVersion)) {
        throw invalid("API version");
    }

    if (supportedApiVersion !== SUPPORTED_API_VERSION) {
        throw new SyncError(
            `Unsupported API version. The server uses v${supportedApiVersion} and this client requires v${SUPPORTED_API_VERSION}. Use matching builds.`,
            {
                kind: "protocol",
                action: "matchVersions",
                retry: "manual",
                versions: {
                    client: SUPPORTED_API_VERSION,
                    server: supportedApiVersion
                }
            }
        );
    }

    if (typeof isAuthenticated !== "boolean") {
        throw invalid("authentication status");
    }

    if (!isAuthenticated) {
        throw SyncError.authentication(
            "Failed to authenticate with the sync-server"
        );
    }

    if (
        !count(cursorHeartbeatMs) ||
        cursorHeartbeatMs < 1 ||
        cursorHeartbeatMs > 15_000
    ) {
        throw invalid("cursor heartbeat interval");
    }

    if (
        typeof serverVersion !== "string" ||
        !serverVersion.trim() ||
        !Array.isArray(mergeableFileExtensions) ||
        !mergeableFileExtensions.every(
            (ext: unknown): ext is string =>
                typeof ext === "string" && !!ext.trim()
        )
    ) {
        throw invalid("server configuration");
    }

    return {
        supportedApiVersion,
        serverVersion,
        isAuthenticated,
        mergeableFileExtensions,
        cursorHeartbeatMs
    };
}

export function vaultSnapshot(value: unknown, hasBase: boolean): VaultSnapshot {
    const { documents, historyReset, headEventId, stateTag } = record(value);

    if (
        !Array.isArray(documents) ||
        !isVaultUpdateId(headEventId) ||
        !matchesEvent(stateTag, headEventId) ||
        ((hasBase || historyReset !== undefined) &&
            typeof historyReset !== "boolean")
    ) {
        throw invalid("vault snapshot");
    }

    return {
        documents: documents.map((row: unknown) => {
            const document = vaultDocument(row);

            if (document.version > headEventId) {
                throw invalid("document newer than snapshot");
            }

            return document;
        }),
        headEventId,
        stateTag,
        ...(historyReset !== undefined && { historyReset })
    };
}

export function uploadStatus(value: unknown): UploadStatus {
    const { version, hasHistory } = record(value);

    if (
        (version !== null && !isVaultUpdateId(version)) ||
        typeof hasHistory !== "boolean"
    ) {
        throw invalid("upload status");
    }

    return { version, hasHistory };
}

export function documentUpdate(
    value: unknown,
    expected: DocumentId,
    path: RelativePath | null,
    file?: { hash: ContentHash } & ({ size: number } | { content: Uint8Array })
): DocumentUpdateResponse {
    const reply = record(value);
    const { type, stateTag } = reply;

    if (type === "Conflict" && isVaultUpdateId(reply.headEventId)) {
        return { type, headEventId: reply.headEventId };
    }

    if (
        path === null &&
        type === "Deleted" &&
        reply.documentId === expected &&
        isVaultUpdateId(reply.vaultUpdateId) &&
        matchesEvent(stateTag, reply.vaultUpdateId)
    ) {
        return {
            type,
            documentId: expected,
            stateTag,
            vaultUpdateId: reply.vaultUpdateId
        };
    }

    if (path !== null && type === "Accepted") {
        const document = vaultDocument(reply.document);

        if (
            file &&
            (document.contentVersion !== document.version ||
                document.contentHash !== file.hash ||
                document.contentSize !==
                    ("size" in file ? file.size : file.content.byteLength))
        ) {
            throw invalid("acknowledged file content");
        }

        if (
            document.documentId === expected &&
            document.path === path &&
            matchesEvent(stateTag, document.version)
        ) {
            return { type, document, stateTag };
        }
    }

    throw invalid("document acknowledgement");
}

export function documentHistory(
    value: unknown,
    expected: DocumentId
): HistoryVersion[] {
    if (!Array.isArray(value)) {
        throw invalid("document history");
    }

    return value.map((entry: unknown) => {
        const row = record(entry);
        const { vaultUpdateId, stateTag, contentHash, updatedDate } = row;

        if (!isContentHash(contentHash)) {
            throw invalid("content hash");
        }

        if (
            row.documentId !== expected ||
            !isVaultUpdateId(vaultUpdateId) ||
            !matchesEvent(stateTag, vaultUpdateId) ||
            !date(updatedDate)
        ) {
            throw invalid("history version");
        }

        return {
            ...metadata(row),
            documentId: expected,
            vaultUpdateId,
            stateTag,
            contentHash,
            updatedDate
        };
    });
}

export function trashPage(value: unknown): TrashPage {
    const { documents, nextBefore, totalBytes, totalCount, retentionDays } =
        record(value);

    if (
        !Array.isArray(documents) ||
        (nextBefore !== null && !isVaultUpdateId(nextBefore)) ||
        !count(totalBytes) ||
        !count(totalCount) ||
        !count(retentionDays)
    ) {
        throw invalid("trash page");
    }

    return {
        documents: documents.map(deletedDocument),
        totalBytes,
        totalCount,
        nextBefore,
        retentionDays
    };
}

function vaultDocument(value: unknown): VaultDocument {
    const row = record(value);
    const { version, contentHash, updatedDate } = row;

    if (!isVaultUpdateId(version) || !date(updatedDate)) {
        throw invalid("vault document");
    }

    if (!isContentHash(contentHash)) {
        throw invalid("content hash");
    }

    return {
        ...documentFields(row, version),
        version,
        contentHash,
        updatedDate
    };
}

function deletedDocument(value: unknown): DeletedDocument {
    const row = record(value);
    const { deletedVersion, stateTag, deletedDate } = row;

    if (
        !isVaultUpdateId(deletedVersion) ||
        !matchesEvent(stateTag, deletedVersion) ||
        !date(deletedDate)
    ) {
        throw invalid("deleted document");
    }

    return {
        ...documentFields(row, deletedVersion),
        deletedVersion,
        stateTag,
        deletedDate
    };
}

function documentFields(
    row: Record<string, unknown>,
    version: VaultUpdateId
): Pick<
    VaultDocument,
    | "documentId"
    | "path"
    | "contentVersion"
    | "contentSize"
    | "deviceId"
    | "userId"
> {
    const { documentId, path, contentVersion } = row;

    if (
        !isDocumentId(documentId) ||
        !isRelativePath(path) ||
        !isVaultUpdateId(contentVersion) ||
        contentVersion > version
    ) {
        throw invalid("document identity or version");
    }

    return { ...metadata(row), documentId, path, contentVersion };
}

function metadata({
    contentSize,
    deviceId,
    userId
}: Record<string, unknown>): Pick<
    VaultDocument,
    "contentSize" | "deviceId" | "userId"
> {
    if (
        !count(contentSize) ||
        !isDeviceId(deviceId) ||
        typeof userId !== "string"
    ) {
        throw invalid("document metadata");
    }

    return { contentSize, deviceId, userId };
}

function date(value: unknown): value is string {
    return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function count(value: unknown): value is number {
    return (
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    );
}

function record(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) {
        throw invalid("server response");
    }

    return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(field: string): SyncError {
    return SyncError.protocol(`Invalid ${field}`, "automatic");
}
