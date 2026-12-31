import {
    type DeviceId,
    type DocumentId,
    type VaultUpdateId,
    isDeviceId,
    isDocumentId,
    isVaultUpdateId
} from "../domain";
import type { CursorSpan } from "./types/CursorSpan";
import type { ClientCursors as WireClient } from "./types/ClientCursors";
import type { DocumentWithCursors as WireDocument } from "./types/DocumentWithCursors";
import type { WebSocketServerMessage as WireServerMessage } from "./types/WebSocketServerMessage";
import type { WebSocketClientMessage } from "./types/WebSocketClientMessage";

export interface DocumentWithCursors extends WireDocument {
    documentId: DocumentId;
    vaultUpdateId: VaultUpdateId | null;
}

export interface ClientCursors extends WireClient {
    deviceId: DeviceId;
    documentsWithCursors: DocumentWithCursors[];
}

export type WebSocketServerMessage = WireServerMessage &
    (
        | { type: "pong" }
        | { type: "vaultChanged"; headEventId: VaultUpdateId }
        | { type: "cursorPositions"; clients: ClientCursors[] }
    );

// The server fans out many clients in one frame. Cursor limits apply to
// each originating client independently.
export const MAX_DOCUMENTS = 128;
export const MAX_SPANS = 1024;
export const MAX_MESSAGE_BYTES = 64 * 1024;

export function isClientMessage(
    value: unknown
): value is WebSocketClientMessage {
    if (!isRecord(value)) {
        return false;
    }

    switch (value.type) {
        case "ping":
            return only(value, "type");
        case "handshake":
            return (
                only(value, "type", "token", "deviceId") &&
                typeof value.token === "string" &&
                value.token.isWellFormed() &&
                isDeviceId(value.deviceId)
            );
        case "cursorPositions":
            return (
                only(value, "type", "documentsWithCursors") &&
                validDocuments(value.documentsWithCursors)
            );
        default:
            return false;
    }
}

export function isServerMessage(
    value: unknown
): value is WebSocketServerMessage {
    if (!isRecord(value)) {
        return false;
    }

    switch (value.type) {
        case "pong":
            return only(value, "type");
        case "vaultChanged":
            return (
                only(value, "type", "headEventId") &&
                isVaultUpdateId(value.headEventId)
            );
        case "cursorPositions":
            return (
                only(value, "type", "clients") &&
                Array.isArray(value.clients) &&
                value.clients.every(isClient)
            );
        default:
            return false;
    }
}

export function isCursorSpan(value: unknown): value is CursorSpan {
    return (
        isRecord(value) &&
        only(value, "start", "end") &&
        isPosition(value.start) &&
        isPosition(value.end)
    );
}

function isClient(value: unknown): value is ClientCursors {
    return (
        isRecord(value) &&
        only(value, "userName", "deviceId", "documentsWithCursors") &&
        typeof value.userName === "string" &&
        value.userName.isWellFormed() &&
        isDeviceId(value.deviceId) &&
        validDocuments(value.documentsWithCursors)
    );
}

function validDocuments(value: unknown): value is DocumentWithCursors[] {
    if (!Array.isArray(value) || value.length > MAX_DOCUMENTS) {
        return false;
    }

    let spans = MAX_SPANS;

    for (const doc of value) {
        if (!isDocument(doc)) {
            return false;
        }

        spans -= doc.cursors.length;

        if (spans < 0) {
            return false;
        }
    }

    return true;
}

function isDocument(value: unknown): value is DocumentWithCursors {
    return (
        isRecord(value) &&
        only(value, "documentId", "vaultUpdateId", "cursors") &&
        isDocumentId(value.documentId) &&
        (value.vaultUpdateId === null ||
            isVaultUpdateId(value.vaultUpdateId)) &&
        Array.isArray(value.cursors) &&
        value.cursors.length <= MAX_SPANS &&
        value.cursors.every(isCursorSpan)
    );
}

function only(value: Record<string, unknown>, ...keys: string[]): boolean {
    return Object.keys(value).every((key) => keys.includes(key));
}

function isPosition(value: unknown): value is number {
    return (
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
