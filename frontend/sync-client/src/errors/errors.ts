import type { PathInput } from "../domain";

// The action is advice for the host. Retry describes what the scheduler does
// independently, including a rejected file that waits for the next normal pass.
export type SyncFailure = Readonly<
    | {
          kind: "authentication";
          action: "checkCredentials";
          retry: "manual";
          status?: 401 | 403;
      }
    | {
          kind: "connectivity";
          action: "checkConnection";
          retry: "automatic";
          status?: number;
      }
    | {
          kind: "connectivity";
          action: "checkWebSocket";
          retry: "manual";
      }
    | {
          kind: "storage";
          action: "freeSpace";
          retry: "automatic";
          path?: PathInput;
          deferred?: number;
      }
    | {
          kind: "storage";
          action: "freeServerSpace";
          retry: "automatic";
          status: 507;
      }
    | {
          kind: "storage";
          action: "checkVolume";
          retry: "automatic";
          path: PathInput;
      }
    | {
          kind: "storage";
          action: "checkPermissions";
          path?: PathInput;
          retry: "automatic";
      }
    | {
          kind: "storage";
          action: "awaitUpload";
          retry: "nextSync";
          path: PathInput;
          upload: PathInput;
      }
    | {
          kind: "storage";
          action: "reduceFileSize";
          retry: "nextSync";
          path: PathInput;
          status: 413;
      }
    | {
          kind: "storage";
          action: "raiseFileLimit";
          retry: "manual";
          sizeBytes: number;
          limitBytes: number;
      }
    | {
          kind: "conflict";
          action: "chooseRestorePath" | "reviewHistory";
          retry: "manual";
          path: PathInput;
      }
    | {
          kind: "conflict";
          action: "syncBeforeRestore";
          retry: "manual";
      }
    | {
          kind: "conflict";
          action: "rescan";
          retry: "automatic";
          status: 409;
      }
    | {
          kind: "conflict";
          action: "rescanLocal";
          retry: "automatic";
          path?: PathInput;
      }
    | {
          kind: "conflict";
          action: "reviewConflict" | "adjustIgnoreRules";
          retry: "automatic" | "manual";
          path: PathInput;
      }
    | {
          kind: "protocol";
          action: "matchVersions";
          retry: "manual";
          versions: Readonly<{ client: number; server: number }>;
      }
    | {
          kind: "protocol";
          action: "checkServer";
          retry: "automatic" | "manual";
          status?: number;
      }
    | {
          kind: "protocol";
          action: "checkSettings";
          retry: "manual";
      }
    | {
          kind: "unexpected";
          action: "inspectLogs";
          retry: "automatic";
      }
>;

export type RecoveryAction = SyncFailure["action"];

export class SyncError extends Error {
    public readonly failure: SyncFailure;

    public constructor(
        message: string,
        failure: SyncFailure,
        options?: ErrorOptions
    ) {
        super(message, options);
        this.name = "SyncError";
        this.failure = Object.freeze(failure);
    }

    public static localChange(path?: PathInput): SyncError {
        return new SyncError(path ?? "Local file changed", {
            kind: "conflict",
            action: "rescanLocal",
            retry: "automatic",
            ...(path !== undefined && { path })
        });
    }

    public static readonly isLocalChange = (
        error: unknown
    ): error is SyncError & {
        failure: Extract<SyncFailure, { action: "rescanLocal" }>;
    } => error instanceof SyncError && error.failure.action === "rescanLocal";

    public static protocol(
        message: string,
        retry: "manual" | "automatic",
        options?: ErrorOptions
    ): SyncError {
        return new SyncError(
            message,
            { kind: "protocol", action: "checkServer", retry },
            options
        );
    }

    public static settings(message: string): SyncError {
        return new SyncError(message, {
            kind: "protocol",
            action: "checkSettings",
            retry: "manual"
        });
    }

    public static authentication(
        message: string,
        status?: 401 | 403
    ): SyncError {
        return new SyncError(message, {
            kind: "authentication",
            action: "checkCredentials",
            retry: "manual",
            ...(status !== undefined && { status })
        });
    }
}

export class SyncResetError extends Error {
    public constructor() {
        super("SyncClient has been reset, cleaning up");
        this.name = "SyncResetError";
    }
}

export function classifySyncError(error: unknown): SyncFailure {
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

    return { kind: "unexpected", action: "inspectLogs", retry: "automatic" };
}

export function asSyncError(error: unknown, fallback?: SyncFailure): SyncError {
    if (error instanceof SyncError) {
        return error;
    }

    const failure = classifySyncError(error);

    return new SyncError(
        error instanceof Error ? error.message : String(error),
        failure.kind === "unexpected" && fallback ? fallback : failure,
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

export function rethrowUnlessStorageFull(error: unknown): void {
    // Only a direct file operation can be deferred. A failed journal commit
    // must stop the pass even when its underlying cause is a full disk.
    if (!isStorageFull(error)) {
        throw error;
    }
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
