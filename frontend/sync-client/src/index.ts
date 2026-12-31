export type {
    FileDiagnostic,
    DiagnosticStatus,
    DiagnosticReason,
    DiagnosticWarning,
    IntegrityReport
} from "./sync-operations/diagnostics";
export {
    fileRecovery,
    type RecoveryBin,
    type RecoveryWarning,
    type RecoveryEntry
} from "./file-operations/recovery-bin";

export {
    SyncType,
    SyncStatus,
    type HistoryStats,
    type HistoryEntry,
    type SyncDetails
} from "./tracing/sync-history";
export { isValidVaultName } from "./utils/is-valid-vault-name";
export { Logger, LogLevel, LogLine, meetsLogLevel } from "./tracing/logger";

export {
    type MetadataPersistenceProvider,
    type StoredClient
} from "./persistence/store";
export {
    checkpointHeader,
    checkpointRows,
    replayCheckpoint,
    validateCheckpointHeader,
    validateCheckpointId,
    type CheckpointRow
} from "./persistence/rows";
export {
    incrementalPersistence,
    type CheckpointSnapshot,
    type SnapshotStore,
    type CheckpointFiles
} from "./persistence/checkpoint";
export {
    parseRelativePath,
    parseDocumentId,
    parseDeviceId,
    parsePublicationId,
    parseRecoveryId,
    parseRequestId,
    type DeviceId,
    type PublicationId,
    type RecoveryId,
    type RequestId,
    parseVaultUpdateId,
    parseStateTag,
    parseContentHash,
    type RelativePath,
    type DocumentId,
    type VaultUpdateId,
    type StateTag,
    type ContentHash
} from "./domain";
export type { TransferProgress } from "./sync-operations/transfer-progress";
export {
    previewFirstSync,
    type PreviewOutcome,
    type FirstSyncPreview
} from "./sync-operations/preview";
export type { DeletedDocument, TrashPage } from "./services/sync-service";
export {
    DEFAULT_SETTINGS,
    createIgnoreMatcher,
    validateServerUrl,
    type SyncSettings
} from "./persistence/settings";

export {
    FileKind,
    type FileListing,
    type FileListOptions,
    type FileStat,
    type FileSystemOperations,
    type RecordPublication,
    type FolderChanges
} from "./file-operations/filesystem-operations";
export {
    hash as contentHash,
    tryDecodeText,
    type FileSnapshot
} from "./utils/content-utils";
export type { CursorSpan } from "./services/types/CursorSpan";
export type { UserId } from "./services/types/UserId";
export type { HistoryVersion } from "./services/sync-service";
export type { RemoteClientCursors } from "./sync-operations/cursor-tracker";

export {
    DocumentSyncStatus,
    SyncAttemptStatus,
    SyncClient,
    type NetworkConnectionStatus
} from "./sync-client";
export type { TextWithCursors } from "reconcile-text";
export type { SyncClock } from "./services/clock";

export { normalizePath, PortablePathIndex } from "./utils/portable-path";
export { suggestPath, validatePath } from "./file-operations/local-paths";

export {
    SyncError,
    type SyncFailure,
    type RecoveryAction,
    classifySyncError
} from "./errors/errors";

export type {
    FileStreams,
    UploadSource,
    Download,
    StagedFile
} from "./file-operations/streams";
export {
    fetchTransport,
    type DocumentBody,
    type HttpTransport
} from "./services/sync-service";
