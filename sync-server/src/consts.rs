use std::time::Duration;

use axum::http::HeaderName;

pub const DEFAULT_CONFIG_PATH: &str = "config.yml";

pub const IDLE_CONNECTION_TIMEOUT: Duration = Duration::from_secs(5 * 60);
pub const BUSY_TIMEOUT: Duration = Duration::from_secs(60);

pub const DEFAULT_EVENTS_PAGE_SIZE: usize = 64;
pub const MAX_EVENTS_PAGE_SIZE: usize = 256;
pub const MAX_EVENTS_PAGE_BYTES: usize = 1024 * 1024;

pub const SUPPORTED_API_VERSION: u32 = 4;

pub const DEVICE_ID_HEADER_NAME: HeaderName = HeaderName::from_static("device-id");
pub const HISTORY_HEADER: HeaderName = HeaderName::from_static("x-vault-link-history");
pub const HISTORY_MISMATCH_HEADER: HeaderName =
    HeaderName::from_static("x-vault-link-history-mismatch");
