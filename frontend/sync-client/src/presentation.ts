import type { SyncFailure } from "./errors/errors";
import type {
    DiagnosticStatus,
    DiagnosticReason,
    DiagnosticWarning,
    FileDiagnostic
} from "./sync-operations/diagnostics";
import type { NetworkConnectionStatus } from "./sync-client";
import { SyncType, type HistoryEntry } from "./tracing/sync-history";
import type { TransferProgress } from "./sync-operations/transfer-progress";
import { MERGE_LIMIT } from "./consts";
import type {
    FirstSyncPreview,
    PreviewOutcome
} from "./sync-operations/preview";

const reasons = {
    untracked: "Local file has no checkpoint and awaits discovery.",
    unsupportedEntry: "Unsupported or linked filesystem entry.",
    ignoredLocal:
        "An ignore rule or a reserved metadata path excludes this file.",
    disappeared: "File disappeared during inspection. Run the check again.",
    changedDuringCheck: "File changed during inspection. Run the check again.",
    unreadable: "Could not read a stable local copy. Check access and retry.",
    noComparison: "No reliable comparison with the current server history.",
    folderMove: "This file will move with its local folder.",
    ignoredPath: "An ignore rule covers the local or server path.",
    protectedPath:
        "A protected file or folder occupies this path or an ancestor.",
    unconfirmedWrite:
        "An earlier upload or deletion has no confirmed server reply.",
    displaceFolder:
        "Sync will rename the local folder to make room for the server file.",
    destinationOccupied:
        "Another file, alias or folder occupies the server destination.",
    staleCheckpoint:
        "Both copies are absent. The old checkpoint still needs clearing.",
    remoteDeleteLocalEdit:
        "The server copy was deleted while the local file changed.",
    localCreate: "Local creation awaits upload.",
    remoteDelete: "Server deletion awaits local removal.",
    inconsistentVersion:
        "The checkpoint and server disagree about the same version.",
    localDeleteRemoteEdit:
        "The local file is missing and the server version changed.",
    localDelete: "Local removal awaits server confirmation.",
    remoteCreate: "Server file awaits download.",
    identical: "Local bytes, server hash and checkpoint agree.",
    checkpointPending: "Bytes agree. The checkpoint still needs updating.",
    diverged:
        "Both copies differ from the shared version or have no common base.",
    localRename: "Local rename awaits upload.",
    localEdit: "Local edits await upload.",
    remoteRename: "Server rename awaits a local move.",
    remoteEdit: "New server content awaits download."
};

const labels = {
    upload: "Uploads",
    download: "Downloads",
    merge: "Text merges",
    conflict: "Conflicts",
    possibleConflict: "Possible conflicts",
    unchanged: "Unchanged"
} satisfies Record<PreviewOutcome, string>;

export const previewNote = `This estimate excludes ignored files. Text merges combine both edits. Conflicts keep separate copies. Same-size files over ${MERGE_LIMIT / 1024} KiB are compared during sync.`;

export function previewGroups(
    preview: FirstSyncPreview
): [string, readonly string[]][] {
    const groups: [string, readonly string[]][] = [];

    for (const outcome of Object.keys(labels).filter(isOutcome)) {
        const paths = preview[outcome].map((path) => {
            const to =
                outcome === "conflict" ? preview.renames?.get(path) : undefined;
            return to === undefined ? path : path + " → " + to;
        });

        groups.push([labels[outcome], paths]);
    }

    if (preview.blocked) {
        groups.push(["Downloads blocked by protected paths", preview.blocked]);
    }

    return groups;
}

export function diagnosticStatusLabel(status: DiagnosticStatus): string {
    return status === "awaitingConfirmation" ? "awaiting confirmation" : status;
}

export function diagnosticMessage(reason: DiagnosticReason): string {
    if (reason.code === "sizeLimit") {
        const source = reason.side === "local" ? "Local" : "Server";

        return `${source} file exceeds the configured size limit (${formatBytes(reason.sizeBytes)} > ${formatBytes(reason.limitBytes)}).`;
    }

    if (reason.code === "interruptedOperation") {
        return `Interrupted local ${reason.operation} needs recovery.`;
    }

    if (reason.code === "inconsistentSize") {
        return `The same hash has different sizes on this device (${reason.localBytes} bytes) and the server (${reason.serverBytes} bytes).`;
    }

    return reasons[reason.code];
}

export function diagnosticWarningMessage(warning: DiagnosticWarning): string {
    switch (warning.code) {
        case "snapshotUnavailable": {
            const advice = warning.failure
                ? syncFailureMessage(warning.failure)
                : "Check the connection and credentials before choosing a copy.";

            return (
                "No live server snapshot. Server details are from the last checkpoint. " +
                advice
            );
        }

        case "historyReset":
            return "Server history changed. Compare both copies before syncing.";
        case "recoveryUnavailable":
            return "The local recovery bin could not be inspected.";
        case "conflictingCopies":
            return "Sync cannot determine which copy is authoritative for conflicting files. Compare both versions before replacing either one.";
        case "syncChanged":
            return "Sync changed during this check. Run it again after sync settles.";
        case "missingPath":
            return `Pending document ${warning.documentId} has no recoverable path.`;
        case "missingRecoveryIndex":
            return "Recovery copy has no index entry at " + warning.path;
        case "incompleteRecoveryEntry":
            return "Incomplete recovery entry at " + warning.path;
        case "unreadableRecoveryEntry":
            return "Unreadable recovery entry at " + warning.path;
    }
}

export function matchesDiagnostic(row: FileDiagnostic, query: string): boolean {
    const needle = query.toLowerCase();

    return (
        !needle ||
        [
            row.path,
            row.serverPath,
            row.status,
            diagnosticStatusLabel(row.status),
            row.reason.code,
            diagnosticMessage(row.reason)
        ].some((text) => text?.toLowerCase().includes(needle) === true)
    );
}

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
                `Deletion held until the possible replacement “${failure.upload}” can sync. Check size limits and ignore rules.`
            );
        case "reduceFileSize":
            return (
                path +
                `Upload too large${status}. Reduce the file size or raise the upload limit.`
            );
        case "raiseFileLimit":
            return `This version is ${formatBytes(failure.sizeBytes)}. Raise the current file size limit of ${formatBytes(failure.limitBytes)} before restoring it.`;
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
        case "adjustIgnoreRules":
            return (
                path +
                "Ignore rules block the move. Adjust the rules or free the destination."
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

export function connectionMessage(result: NetworkConnectionStatus): string {
    return result.isSuccessful
        ? `Connected and authenticated with server version ${result.serverVersion}`
        : syncFailureMessage(result.error);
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

function isOutcome(value: string): value is PreviewOutcome {
    return Object.hasOwn(labels, value);
}
