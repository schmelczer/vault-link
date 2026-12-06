use std::time::Duration;

use axum::http::HeaderName;

pub const DEFAULT_CONFIG_PATH: &str = "config.yml";

pub const IDLE_CONNECTION_TIMEOUT: Duration = Duration::from_mins(5);
pub const BUSY_TIMEOUT: Duration = Duration::from_mins(1);
pub const MAX_CONFIG_DURATION: Duration = Duration::from_hours(24 * 365);

pub const DEFAULT_EVENTS_PAGE_SIZE: usize = 64;
pub const MAX_EVENTS_PAGE_SIZE: usize = 256;
pub const MAX_EVENTS_PAGE_BYTES: usize = 1024 * 1024;

pub const MAX_SOCKET_MESSAGE_BYTES: usize = 64 * 1024;
pub const MAX_CURSOR_DOCUMENTS: usize = 128;
pub const MAX_CURSOR_SPANS: usize = 1024;
pub const MAX_CURSOR_PATH_BYTES: usize = 4096;
pub const MAX_CURSOR_TOTAL_PATH_BYTES: usize = 16 * 1024;
pub const CURSOR_RATE_LIMIT_BURST: u32 = 64;
pub const CURSOR_RATE_LIMIT_INTERVAL: Duration = Duration::from_millis(33);

pub const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(10);

pub const SUPPORTED_API_VERSION: u32 = 4;

pub const DEVICE_ID_HEADER_NAME: HeaderName = HeaderName::from_static("device-id");
pub const HISTORY_HEADER: HeaderName = HeaderName::from_static("x-vault-link-history");
pub const HISTORY_MISMATCH_HEADER: HeaderName =
    HeaderName::from_static("x-vault-link-history-mismatch");
