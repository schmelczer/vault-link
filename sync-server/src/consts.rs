use std::time::Duration;

use axum::http::HeaderName;

pub const DEFAULT_CONFIG_PATH: &str = "config.yml";

pub const IDLE_CONNECTION_TIMEOUT: Duration = Duration::from_mins(5);
pub const BUSY_TIMEOUT: Duration = Duration::from_mins(1);
pub const MAX_CONFIG_DURATION: Duration = Duration::from_hours(24 * 365);

pub const DEFAULT_HISTORY_PAGE_SIZE: usize = 64;
pub const MAX_HISTORY_PAGE_SIZE: usize = 256;

pub const MAX_SOCKET_MESSAGE_BYTES: usize = 64 * 1024;
pub const MAX_CURSOR_DOCUMENTS: usize = 128;
pub const MAX_CURSOR_SPANS: usize = 1024;
pub const MAX_CURSOR_PATH_BYTES: usize = 4096;
pub const MAX_CURSOR_TOTAL_PATH_BYTES: usize = 16 * 1024;

pub const CURSOR_RATE_LIMIT_BURST: u32 = 64;
pub const CURSOR_RATE_LIMIT_INTERVAL: Duration = Duration::from_millis(33);

pub const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(10);

pub const SUPPORTED_API_VERSION: u32 = 6;

pub const DEVICE_ID_HEADER_NAME: HeaderName = HeaderName::from_static("device-id");

pub const CHUNK_SIZE: usize = 64 * 1024;

pub const METADATA_HEADER: HeaderName = HeaderName::from_static("vaultlink-metadata");
pub const HASH_HEADER: HeaderName = HeaderName::from_static("vaultlink-sha256");
