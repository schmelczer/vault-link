use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

use super::ids::{DeviceId, DocumentId, UserId, VaultUpdateId};

#[derive(Debug, Default, Serialize, sqlx::FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct UploadStatus {
    pub version: Option<VaultUpdateId>,
    pub has_history: bool,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct DeletedDocument {
    #[sqlx(try_from = "uuid::fmt::Hyphenated")]
    pub document_id: DocumentId,
    pub path: String,
    pub deleted_version: VaultUpdateId,
    pub state_tag: String,
    pub content_version: VaultUpdateId,
    #[sqlx(try_from = "i64")]
    pub content_size: usize,
    #[serde(with = "time::serde::rfc3339")]
    #[cfg_attr(test, ts(type = "string"))]
    pub deleted_date: OffsetDateTime,
    pub user_id: UserId,
    pub device_id: DeviceId,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct TrashPage {
    pub documents: Vec<DeletedDocument>,
    pub total_count: i64,
    pub total_bytes: i64,
    pub next_before: Option<VaultUpdateId>,
    pub retention_days: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct DocumentVersionWithoutContent {
    pub vault_update_id: VaultUpdateId,
    // Checkpoint of this exact content event, including across restores.
    pub state_tag: String,
    #[sqlx(try_from = "uuid::fmt::Hyphenated")]
    pub document_id: DocumentId,
    #[serde(with = "time::serde::rfc3339")]
    #[cfg_attr(test, ts(type = "string"))]
    pub updated_date: OffsetDateTime,
    pub user_id: UserId,
    pub device_id: DeviceId,
    #[sqlx(try_from = "i64")]
    pub content_size: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub content_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct VaultDocument {
    #[sqlx(try_from = "uuid::fmt::Hyphenated")]
    pub document_id: DocumentId,

    pub path: String,
    pub version: VaultUpdateId,
    pub content_version: VaultUpdateId,

    #[serde(with = "time::serde::rfc3339")]
    #[cfg_attr(test, ts(type = "string"))]
    pub updated_date: OffsetDateTime,

    pub user_id: UserId,
    pub device_id: DeviceId,

    #[sqlx(try_from = "i64")]
    pub content_size: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub content_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct VaultSnapshot {
    pub head_event_id: VaultUpdateId,
    pub state_tag: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub history_reset: Option<bool>,
    pub documents: Vec<VaultDocument>,
}
