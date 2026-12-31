import type { RelativePath } from "../domain";
import {
    isStoragePermissionError,
    rethrowUnlessStorageFull,
    SyncError
} from "../errors/errors";

// A file may wait for space or permissions. Metadata failures must stop the pass.
export function deferStorageError(
    batch: { failure?: SyncError },
    error: unknown,
    path: RelativePath
): void {
    if (!isStoragePermissionError(error)) {
        rethrowUnlessStorageFull(error);
        return;
    }

    batch.failure ??= new SyncError(
        `Cannot modify “${path}”. Check file and folder permissions.`,
        {
            kind: "storage",
            action: "checkPermissions",
            retry: "automatic",
            path
        },
        { cause: error }
    );
}
