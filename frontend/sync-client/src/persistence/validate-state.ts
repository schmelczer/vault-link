import {
    isContentHash,
    isDocumentId,
    isLocalPath,
    isPublicationId,
    isRelativePath,
    isRequestId,
    isStateTag,
    isVaultUpdateId,
    matchesEvent
} from "../domain";
import { SyncError } from "../errors/sync-error";
import type { SyncSettings } from "./settings";
import type {
    DocState,
    PendingOperation,
    RemoteDocMeta,
    SyncState
} from "./state";

type Fields = Omit<SyncState, "docs" | "remoteDocs" | "inFlight">;

export function isRecord(value: unknown): value is Record<string, unknown> {
    return (
        typeof value === "object" &&
        value !== null &&
        (Object.getPrototypeOf(value) === Object.prototype ||
            Object.getPrototypeOf(value) === null)
    );
}

export function validateStoredSettings(
    value: unknown
): asserts value is Partial<SyncSettings> | undefined {
    if (value === undefined) {
        return;
    }

    if (!isRecord(value)) {
        throw invalid("checkpoint settings");
    }

    for (const field of ["remoteUri", "token", "vaultName"]) {
        if (field in value && typeof value[field] !== "string") {
            throw invalid("checkpoint settings");
        }
    }

    for (const field of [
        "webSocketRetryIntervalMs",
        "requestTimeoutMs",
        "networkRetryIntervalMs",
        "syncIntervalMs"
    ]) {
        if (value[field] !== undefined && typeof value[field] !== "number") {
            throw invalid("checkpoint interval");
        }
    }

    if (
        value.isSyncEnabled !== undefined &&
        typeof value.isSyncEnabled !== "boolean"
    ) {
        throw invalid("checkpoint settings");
    }
}

export function validateCheckpointFields(
    value: unknown
): asserts value is Fields {
    if (
        !isRecord(value) ||
        typeof value.vaultKey !== "string" ||
        !optional(value.pendingStateTag, isStateTag)
    ) {
        throw invalid("vault checkpoint header");
    }

    // Partial scan checkpoints cannot use a conditional read. When both
    // fields exist they must describe the same event.
    if (
        !optional(value.headEventId, isVaultUpdateId) ||
        !optional(value.stateTag, isStateTag) ||
        (isVaultUpdateId(value.headEventId) &&
            value.stateTag !== undefined &&
            !matchesEvent(value.stateTag, value.headEventId))
    ) {
        throw invalid("vault checkpoint event or state tag");
    }
}

export function validateStoredState(
    value: unknown
): asserts value is SyncState {
    if (!isRecord(value)) {
        throw invalid("sync checkpoint");
    }

    const { docs, remoteDocs, inFlight } = value;
    validateCheckpointFields(value);
    validateTable(docs, validateDoc);
    validateTable(remoteDocs, validateRemote);

    if (inFlight !== undefined) {
        validateTable(inFlight, validateOperation);
    }
}

export function validateDoc(value: unknown): asserts value is DocState {
    if (
        !isRecord(value) ||
        !validRevision(value) ||
        !optional(value.basePath, isLocalPath) ||
        !optional(value.baseVersion, isVaultUpdateId) ||
        !optional(value.discardedBranchHash, isContentHash) ||
        !optional(value.discardedWriteHash, isContentHash) ||
        !optional(value.baseContent, validBase)
    ) {
        throw invalid("local document");
    }

    if (!optional(value.path, isLocalPath)) {
        throw invalid("local filename");
    }

    if (
        value.observedHash === undefined
            ? value.publicationId !== undefined ||
              value.fingerprint !== undefined
            : !isContentHash(value.observedHash) || value.path === undefined
    ) {
        throw invalid("local file revision");
    }

    if (!optional(value.changeGeneration, count)) {
        throw invalid("local change generation");
    }

    if (
        value.unconfirmed !== undefined &&
        (!Array.isArray(value.unconfirmed) ||
            !value.unconfirmed.every(validUpload))
    ) {
        throw invalid("unconfirmed upload");
    }
}

export function validateRemote(value: unknown): asserts value is RemoteDocMeta {
    if (!isRecord(value) || !isContentHash(value.contentHash)) {
        throw invalid("content hash");
    }

    if (
        !isRelativePath(value.path) ||
        !isVaultUpdateId(value.version) ||
        !isVaultUpdateId(value.contentVersion) ||
        value.contentVersion > value.version ||
        !count(value.contentSize) ||
        typeof value.userId !== "string"
    ) {
        throw invalid("remote document");
    }
}

export function validateOperation(
    value: unknown
): asserts value is PendingOperation {
    if (!isRecord(value) || !validOperation(value)) {
        throw invalid("pending operation");
    }
}

function validOperation(value: Record<string, unknown>): boolean {
    switch (value.kind) {
        case "upload":
            return validUpload(value);
        case "delete":
            return Object.keys(value).length === 1;
        case "write":
            return (
                isLocalPath(value.path) &&
                isContentHash(value.resultHash) &&
                validBase(value.base) &&
                isVaultUpdateId(value.baseVersion) &&
                value.base.version <= value.baseVersion &&
                optional(value.basePath, isLocalPath) &&
                optional(value.publicationId, isPublicationId)
            );
        case "move":
            if (!isLocalPath(value.from) || !isLocalPath(value.path)) {
                throw invalid("local filename");
            }

            return (
                isRequestId(value.requestId) &&
                typeof value.recoverable === "boolean" &&
                isContentHash(value.expectedHash) &&
                optional(value.remotePath, isRelativePath)
            );
        default:
            return false;
    }
}

function validateTable<T>(
    value: unknown,
    validate: (row: unknown) => asserts row is T
): asserts value is Record<string, T> {
    if (!isRecord(value)) {
        throw invalid("checkpoint table");
    }

    for (const [id, row] of Object.entries(value)) {
        if (!isDocumentId(id)) {
            throw invalid("document ID");
        }

        validate(row);
    }
}

function validUpload(value: unknown): boolean {
    return (
        isRecord(value) &&
        value.kind === "upload" &&
        isRequestId(value.requestId) &&
        isStateTag(value.baseStateTag) &&
        optional(value.hash, isContentHash) &&
        optional(value.noHistoryAt, isStateTag) &&
        (value.parentVersion === null ||
            isVaultUpdateId(value.parentVersion)) &&
        (value.path === null || isRelativePath(value.path))
    );
}

function validBase(
    value: unknown
): value is NonNullable<DocState["baseContent"]> {
    return (
        isRecord(value) &&
        isContentHash(value.hash) &&
        isVaultUpdateId(value.version)
    );
}

function validRevision(value: Record<string, unknown>): boolean {
    return (
        optional(value.publicationId, isPublicationId) &&
        (value.localId === undefined || typeof value.localId === "string") &&
        (value.fingerprint === undefined ||
            typeof value.fingerprint === "string")
    );
}

function count(value: unknown): boolean {
    return (
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    );
}

function optional(value: unknown, valid: (v: unknown) => boolean): boolean {
    return value === undefined || valid(value);
}

function invalid(field: string): SyncError {
    return SyncError.protocol("Invalid " + field, "manual");
}
