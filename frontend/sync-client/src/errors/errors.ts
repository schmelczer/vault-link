export class SyncResetError extends Error {
    public constructor() {
        super("SyncClient has been reset, cleaning up");
        this.name = "SyncResetError";
    }
}

export class ServerVersionMismatchError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = "ServerVersionMismatchError";
    }
}

export class AuthenticationError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = "AuthenticationError";
    }
}

export class ConflictingPathError extends Error {
    public constructor(path: string) {
        super(`Conflicting path: ${path}`);
        this.name = "ConflictingPathError";
    }
}

export class PermanentSyncError extends Error {
    public readonly status: number | undefined;

    public constructor(
        message?: string,
        options?: ErrorOptions & { status?: number }
    ) {
        super(message, options);
        this.status = options?.status;
    }
}

// One file needs attention. Other paths can still sync on the normal schedule.
export class UploadSizeError extends Error {
    public constructor(path: string, cause: PermanentSyncError) {
        super(`Upload too large for “${path}” (${cause.message})`, { cause });
        this.name = "UploadSizeError";
    }
}

// A concurrent edit needs a fresh scan, even if the fingerprint is unchanged.
export class LocalChangesDuringReconciliation extends Error {
    public constructor(public readonly path?: string) {
        super(path);
    }
}

export function rethrowUnlessStorageFull(error: unknown): void {
    if (
        error instanceof Error &&
        (error.name === "QuotaExceededError" ||
            ("code" in error &&
                (error.code === "ENOSPC" || error.code === "EDQUOT")))
    ) {
        return;
    }

    throw error;
}

export function isPermanentFailure(error: unknown): boolean {
    return (
        error instanceof PermanentSyncError ||
        error instanceof AuthenticationError ||
        error instanceof ServerVersionMismatchError
    );
}
