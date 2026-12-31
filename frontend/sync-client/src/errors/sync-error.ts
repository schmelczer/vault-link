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
          action: "reviewConflict";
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
