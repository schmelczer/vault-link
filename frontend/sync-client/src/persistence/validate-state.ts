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
import { SyncError } from "../errors/errors";
import type {
    DocState,
    PendingOperation,
    RemoteDocMeta,
    SyncState
} from "./state";

type Fields = Omit<SyncState, "docs" | "remoteDocs" | "inFlight">;

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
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

// Check the complete base once. Subsequent log records only need to
// validate their replacement rows, even for a large vault.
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

    for (const [id, doc] of Object.entries(docs)) {
        if (doc.oversized !== undefined && (remoteDocs[id] || inFlight?.[id])) {
            throw invalid("size exclusion");
        }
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
        value.oversized !== undefined &&
        (!isRecord(value.oversized) ||
            !validRevision(value.oversized) ||
            !isLocalPath(value.oversized.path) ||
            value.path !== undefined ||
            value.basePath !== undefined)
    ) {
        throw invalid("size exclusion");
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
    if (!isRecord(value)) {
        throw invalid("pending operation");
    }

    switch (value.kind) {
        case "upload":
            if (validUpload(value)) {
                return;
            }

            break;
        case "delete":
            return;
        case "write":
            if (
                isLocalPath(value.path) &&
                isContentHash(value.resultHash) &&
                validBase(value.base) &&
                isVaultUpdateId(value.baseVersion) &&
                optional(value.basePath, isLocalPath) &&
                optional(value.publicationId, isPublicationId)
            ) {
                return;
            }

            break;
        case "move":
            if (!isLocalPath(value.from) || !isLocalPath(value.path)) {
                throw invalid("local filename");
            }

            if (
                isRequestId(value.requestId) &&
                typeof value.recoverable === "boolean" &&
                isContentHash(value.expectedHash) &&
                optional(value.remotePath, isRelativePath)
            ) {
                return;
            }

            break;
    }

    throw invalid("pending operation");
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

function validBase(value: unknown): boolean {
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
