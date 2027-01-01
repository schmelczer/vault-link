import { SyncError, type SyncFailure } from "./sync-error";

export { SyncError, type SyncFailure, type RecoveryAction } from "./sync-error";

export class SyncResetError extends Error {
    public constructor() {
        super("SyncClient has been reset, cleaning up");
        this.name = "SyncResetError";
    }
}

export function classifySyncError(
    error: unknown,
    origin: "client" | "network" = "client"
): SyncFailure {
    // Wrappers around a failed metadata commit may carry the only evidence
    // of a full disk. Keep the original exception out of serializable results.
    const seen = new Set<Error>();

    while (error instanceof Error && !seen.has(error)) {
        if (error instanceof SyncError) {
            return error.failure;
        }

        const failure = nativeFailure(error);
        if (failure) {
            return failure;
        }

        seen.add(error);
        error = error.cause;
    }

    return origin === "network"
        ? {
              kind: "connectivity",
              action: "checkConnection",
              retry: "automatic"
          }
        : { kind: "unexpected", action: "inspectLogs", retry: "automatic" };
}

export function asSyncError(
    error: unknown,
    origin: "client" | "network" = "client"
): SyncError {
    if (error instanceof SyncError) {
        return error;
    }

    return new SyncError(
        error instanceof Error ? error.message : String(error),
        classifySyncError(error, origin),
        { cause: error }
    );
}

export function isStorageFull(error: unknown): boolean {
    return (
        error instanceof Error &&
        (error.name === "QuotaExceededError" ||
            ("code" in error &&
                (error.code === "ENOSPC" || error.code === "EDQUOT")))
    );
}

export function isStoragePermissionError(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }

    const code = "code" in error ? error.code : undefined;

    return (
        error.name === "NotAllowedError" ||
        error.name === "NotReadableError" ||
        code === "EACCES" ||
        code === "EPERM" ||
        code === "EROFS"
    );
}

function nativeFailure(error: Error): SyncFailure | undefined {
    if (isStorageFull(error)) {
        return { kind: "storage", action: "freeSpace", retry: "automatic" };
    }

    if (isStoragePermissionError(error)) {
        return {
            kind: "storage",
            action: "checkPermissions",
            retry: "automatic"
        };
    }

    const code = "code" in error ? error.code : undefined;
    if (
        error.name === "TimeoutError" ||
        error.name === "NetworkError" ||
        code === "ECONNRESET" ||
        code === "ECONNREFUSED" ||
        code === "ETIMEDOUT" ||
        code === "ENOTFOUND" ||
        code === "ENETUNREACH" ||
        code === "EAI_AGAIN"
    ) {
        return {
            kind: "connectivity",
            action: "checkConnection",
            retry: "automatic"
        };
    }

    return undefined;
}
