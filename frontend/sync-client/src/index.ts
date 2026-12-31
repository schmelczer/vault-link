export {
    SyncClient,
    SyncAttemptStatus,
    DocumentSyncStatus,
    type SyncClientOptions,
    type NetworkConnectionStatus,
    type SyncedDocument
} from "./sync-client";
export {
    DEFAULT_SETTINGS,
    validateServerUrl,
    type SyncSettings
} from "./persistence/settings";
export { isValidVaultName } from "./utils/is-valid-vault-name";
export {
    SyncError,
    classifySyncError,
    type SyncFailure,
    type RecoveryAction
} from "./errors/errors";

export { Logger, LogLevel, type LogLine } from "./tracing/logger";
export {
    SyncType,
    SyncStatus,
    type SyncHistoryView,
    type HistoryStats,
    type HistoryEntry,
    type SyncDetails
} from "./tracing/sync-history";
export type { EventSource } from "./utils/data-structures/event-listeners";
export type { TransferProgress } from "./sync-operations/transfer-progress";
export type {
    IndexedFile,
    PendingTransfers
} from "./sync-operations/pending-transfers";
export type { RemoteClientCursors } from "./sync-operations/cursor-tracker";
export type { CursorSpan } from "./services/types/CursorSpan";
export type { UserId } from "./services/types/UserId";

export type {
    DocumentVersion,
    HistoryVersion,
    DeletedDocument,
    TrashPage
} from "./services/sync-service";
export type {
    DeviceId,
    DocumentId,
    RelativePath,
    VaultUpdateId,
    StateTag,
    ContentHash
} from "./domain";
