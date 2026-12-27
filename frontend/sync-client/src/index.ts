export { CLIENT_DATA_FILENAME } from "./consts";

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
export { type RelativePath } from "./persistence/state";
export {
    DEFAULT_SETTINGS,
    createIgnoreMatcher,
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
export { tryDecodeText, type FileSnapshot } from "./utils/content-utils";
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

export { normalizePath, PortablePathIndex } from "./utils/portable-path";
export { suggestPath, validatePath } from "./file-operations/local-paths";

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
export {
    fetchTransport,
    type DocumentBody,
    type HttpTransport
} from "./services/sync-service";
