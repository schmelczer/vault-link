import type { DocumentId, RelativePath } from "../domain";
import {
    isStorageFull,
    isStoragePermissionError,
    SyncError
} from "../errors/errors";

export type Deferral =
    | { kind: "protected" | "dependent" }
    | { kind: "full"; path: RelativePath }
    | { kind: "permission" | "rejected"; error: SyncError };

// One record per document for the whole pass. Independent transfers can
// finish before the scheduler learns which work needs a retry.
export class Deferrals {
    public readonly reasons = new Map<DocumentId, Deferral>();
    private blockedDownload?: RelativePath;

    public protect(ids: Iterable<DocumentId>, incoming?: RelativePath): void {
        for (const id of ids) {
            if (!this.reasons.has(id)) {
                this.reasons.set(id, { kind: "protected" });
            }
        }

        if (incoming !== undefined) {
            this.blockedDownload = incoming;
        }
    }

    public storage(id: DocumentId, path: RelativePath, error: unknown): void {
        if (isStorageFull(error)) {
            this.reasons.set(id, { kind: "full", path });
            return;
        }

        if (!isStoragePermissionError(error)) {
            throw error;
        }

        this.reasons.set(id, {
            kind: "permission",
            error: new SyncError(
                `Cannot modify “${path}”. Check file and folder permissions.`,
                {
                    kind: "storage",
                    action: "checkPermissions",
                    retry: "automatic",
                    path
                },
                { cause: error }
            )
        });
    }

    public dependent(id: DocumentId): void {
        if (!this.reasons.has(id)) {
            this.reasons.set(id, { kind: "dependent" });
        }
    }

    public reject(id: DocumentId, error: SyncError): void {
        this.reasons.set(id, { kind: "rejected", error });
    }

    // A rejected upload waits for the next edit. A blocked incoming file
    // must still schedule a retry even if an upload was rejected too.
    public finish(): void {
        let rejected: SyncError | undefined = undefined;
        let full: RelativePath | undefined = undefined;
        let count = 0;

        for (const reason of this.reasons.values()) {
            switch (reason.kind) {
                case "protected":
                    break;
                case "permission":
                    throw reason.error;
                case "rejected":
                    rejected ??= reason.error;
                    break;
                case "full":
                    full ??= reason.path;
                    count++;
                    break;
                case "dependent":
                    count++;
                    break;
            }
        }

        const blocked = this.blockedDownload;
        if (blocked !== undefined) {
            throw new SyncError(
                `A protected local path blocks the incoming file “${blocked}”.`,
                {
                    kind: "conflict",
                    action: "reviewConflict",
                    retry: "automatic",
                    path: blocked
                }
            );
        }

        if (full !== undefined) {
            throw new SyncError(
                `Insufficient storage for “${full}” (${count} deferred). Free space to retry.`,
                {
                    kind: "storage",
                    action: "freeSpace",
                    retry: "automatic",
                    path: full,
                    deferred: count
                }
            );
        }

        if (rejected) {
            throw rejected;
        }
    }
}
