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

/**
 * Retry reconciliation against fresh local state. Raised when a local file
 * changes concurrently during planning or apply. The scheduler queues another
 * pass without reporting this as a sync failure.
 */
export class LocalChangesDuringReconciliation extends Error {
    // A detected edit must be re-read even if the adapter reports the old fingerprint.
    public constructor(public readonly path?: string) {
        super(path);
    }
}

export function isPermanentFailure(error: unknown): boolean {
    return (
        error instanceof PermanentSyncError ||
        error instanceof AuthenticationError ||
        error instanceof ServerVersionMismatchError
    );
}
