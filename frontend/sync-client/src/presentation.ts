import type { SyncFailure } from "./errors/errors";
import { SyncType, type HistoryEntry } from "./tracing/sync-history";
import type { TransferProgress } from "./sync-operations/transfer-progress";

export function syncFailureMessage(failure: SyncFailure): string {
    const path = "path" in failure ? `“${failure.path}” · ` : "";
    const status = "status" in failure ? ` (HTTP ${failure.status})` : "";

    switch (failure.action) {
        case "checkCredentials":
            return `Access denied${status}. Check your token and permission to access this vault.`;
        case "checkConnection":
            return `The server is unavailable${status}. Check the connection and try again.`;
        case "checkWebSocket":
            return "Could not open a WebSocket. Check the server address and proxy settings, then reconnect.";
        case "freeSpace": {
            const count = failure.deferred;
            const deferred =
                count === undefined
                    ? ""
                    : ` ${count} ${count === 1 ? "file" : "files"} deferred.`;

            return (
                path +
                "Insufficient storage. Free space on this device and retry." +
                deferred
            );
        }

        case "freeServerSpace":
            return `The server is out of storage${status}. Ask the server operator to free space, then retry.`;
        case "checkVolume":
            return (
                path +
                "The storage volume changed. Reconnect the original volume before syncing deletions."
            );
        case "checkPermissions":
            return (
                path +
                "Vault storage is inaccessible. Check read and write permissions and retry."
            );
        case "awaitUpload":
            return (
                path +
                `Deletion held until the possible replacement “${failure.upload}” can sync.`
            );
        case "reduceFileSize":
            return (
                path +
                `Upload too large${status}. Reduce the file size or raise the upload limit.`
            );
        case "chooseRestorePath":
            return (
                path +
                "The destination is taken or this deletion is no longer available. Choose another path or refresh the list."
            );
        case "reviewHistory":
            return (
                path +
                "The file changed before this version could be restored. Review its latest history and try again."
            );
        case "syncBeforeRestore":
            return "Wait for the current file to sync before restoring a version.";
        case "rescanLocal":
        case "rescan":
            return (
                path +
                `Files changed during sync${status}. Run sync again to refresh the vault.`
            );
        case "reviewConflict":
            return (
                path +
                "Check for conflicting files or folders. Compare both copies before resolving the conflict."
            );
        case "matchVersions": {
            const { client, server } = failure.versions;

            return `Incompatible sync API (client v${client}, server v${server}). Install compatible client and server versions.`;
        }

        case "checkServer":
            return `Unexpected server response${status}. Check the server configuration and logs.`;
        case "checkSettings":
            return "Check the server URL and vault name in sync settings.";
        case "inspectLogs":
            return "Sync failed. Check the logs for details and retry.";
    }
}

export function historyMessage(entry: HistoryEntry): string {
    if ("error" in entry) {
        return syncFailureMessage(entry.error);
    }

    if (entry.origin === "remote") {
        return "Remote change applied";
    }

    return entry.details.type === SyncType.DELETE
        ? "Document deleted"
        : "Document committed";
}

export function formatBytes(size: number): string {
    const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
    let unit = 0;

    while (size >= 1024 && unit < units.length - 1) {
        size /= 1024;
        unit++;
    }

    return `${+size.toFixed(1)} ${units[unit]}`;
}

export function transferDetails(progress: TransferProgress): string {
    const { transferredBytes, totalBytes, bytesPerSecond, remainingFiles } =
        progress;
    const bytes = `${formatBytes(transferredBytes)} / ${formatBytes(totalBytes)}`;
    const rate =
        bytesPerSecond > 0 ? ` · ${formatBytes(bytesPerSecond)}/s` : "";
    const files =
        remainingFiles === 1 ? "1 more file" : `${remainingFiles} more files`;

    return bytes + rate + " · " + files;
}
