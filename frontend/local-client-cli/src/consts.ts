export const METADATA_DIRECTORY = ".vaultlink";
export const CHECKPOINT_FILENAME = "state.sqlite";

export const SYNC_INTERVAL_MS = 60_000;
export const WATCHER_RETRY_INTERVAL_MS = 3_000;

export const HEALTH_HOST = "127.0.0.1";
export const HEALTH_PATH = "/health";
export const HEALTH_CHECK_TIMEOUT_MS = 4_000;

export const MAX_PORT = 2 ** 16 - 1;

// Node resets delays above the signed 32-bit limit to 1 ms.
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
