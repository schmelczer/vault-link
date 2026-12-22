export {
    SyncType,
    SyncStatus,
    type HistoryStats,
    type HistoryEntry,
    type SyncDetails
} from "./tracing/sync-history";
export { isValidVaultName, parseServerUrl } from "./utils/connection";
export { Logger, LogLevel, LogLine, meetsLogLevel } from "./tracing/logger";

export {
    CLIENT_DATA_FILENAME,
    DEFAULT_SETTINGS,
    createIgnoreMatcher,
    type MetadataPersistenceProvider,
    type RelativePath,
    type StoredClient,
    type SyncSettings
} from "./persistence/store";

export {
    FileKind,
    type FileStat,
    type FileSystemOperations
} from "./file-operations/filesystem-operations";
export {
    decodeText,
    tryDecodeText,
    type FileSnapshot
} from "./utils/content-utils";
export type { CursorSpan } from "./services/types/CursorSpan";
export type { ClientCursors } from "./services/types/ClientCursors";
export type { UserId } from "./services/types/UserId";
export type { DocumentVersionWithoutContent } from "./services/types/DocumentVersionWithoutContent";
export type { MaybeOutdatedClientCursors } from "./sync-operations/cursor-tracker";

export {
    DocumentSyncStatus,
    SyncAttemptStatus,
    SyncClient,
    type NetworkConnectionStatus
} from "./sync-client";
export type { TextWithCursors, CursorPosition } from "reconcile-text";
export type { SyncClock } from "./services/clock";

export {
    getPathKey,
    normalizePath,
    pathsConflict,
    appendSuffix,
    isPortableSegment
} from "./utils/portable-path";

export {
    isPermanentFailure,
    AuthenticationError,
    PermanentSyncError,
    ServerVersionMismatchError,
    LocalChangesDuringReconciliation
} from "./errors/errors";

export type {
    FileStreams,
    UploadSource,
    Download,
    StagedFile
} from "./file-operations/streams";
export type { DocumentBody, HttpTransport } from "./services/sync-service";
export { MERGE_LIMIT } from "./sync-operations/content";
