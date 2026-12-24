export const SUPPORTED_API_VERSION = 8;

export const CLIENT_DATA_FILENAME = "data.json";
export const INTERNAL_DIRECTORY = ".vault-link-sync";

export const CURSOR_HEARTBEAT_INTERVAL_MS = 15_000;
export const WEBSOCKET_PING_INTERVAL_MS = 15_000;
export const WEBSOCKET_RECEIVE_TIMEOUT_MS = WEBSOCKET_PING_INTERVAL_MS * 3;
export const MIN_STREAMING_TIMEOUT_MS = 30 * 60_000;

export const HISTORY_MERGE_INTERVAL_MS = 60_000;
export const MAX_HISTORY_ENTRY_COUNT = 5_000;
export const MAX_LOG_MESSAGE_COUNT = 1_000;

// The diff's WebAssembly heap stays allocated during later transfers.
// Bound each input before decoding, including the historical version.
export const MERGE_LIMIT = 16 * 1024;

export const EMPTY_HASH =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
