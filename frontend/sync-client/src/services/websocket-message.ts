import {
    isDeviceId,
    isDocumentId,
    isRelativePath,
    isVaultUpdateId
} from "../domain";
import type { CursorSpan } from "./types/CursorSpan";
import type { DocumentWithCursors } from "./types/DocumentWithCursors";
import type { WebSocketServerMessage } from "./types/WebSocketServerMessage";
import type { WebSocketClientMessage } from "./types/WebSocketClientMessage";

// The server fans out many clients in one frame. Cursor limits apply to
// each originating client independently, including the UTF-8 path budget.
export const MAX_DOCUMENTS = 128;
export const MAX_SPANS = 1024;
export const MAX_PATH_BYTES = 4096;
export const MAX_TOTAL_PATH_BYTES = 16 * 1024;
export const MAX_MESSAGE_BYTES = 64 * 1024;
const encoder = new TextEncoder();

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

function isClient(value: unknown): boolean {
    return (
        isRecord(value) &&
        only(value, "userName", "deviceId", "documentsWithCursors") &&
        typeof value.userName === "string" &&
        isDeviceId(value.deviceId) &&
        validDocuments(value.documentsWithCursors)
    );
}

function validDocuments(value: unknown): boolean {
    if (!Array.isArray(value) || value.length > MAX_DOCUMENTS) {
        return false;
    }

    let remaining = MAX_TOTAL_PATH_BYTES;
    let spans = MAX_SPANS;

    for (const doc of value) {
        if (!isDocument(doc)) {
            return false;
        }

        const bytes = encoder.encode(doc.relativePath).length;
        remaining -= bytes;
        spans -= doc.cursors.length;

        if (bytes > MAX_PATH_BYTES || remaining < 0 || spans < 0) {
            return false;
        }
    }

    return true;
}

function isDocument(value: unknown): value is DocumentWithCursors {
    return (
        isRecord(value) &&
        only(value, "documentId", "relativePath", "vaultUpdateId", "cursors") &&
        isDocumentId(value.documentId) &&
        isRelativePath(value.relativePath) &&
        value.relativePath.isWellFormed() &&
        !/\p{Cc}/u.test(value.relativePath) &&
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
