use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

use super::ids::{DeviceId, DocumentId, UserId, VaultUpdateId};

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
}

impl VaultDocument {
    pub fn from_version(
        path: String,
        version: VaultUpdateId,
        doc: DocumentVersionWithoutContent,
    ) -> Self {
        Self {
            document_id: doc.document_id,
            path,
            version,
            content_version: doc.vault_update_id,
            updated_date: doc.updated_date,
            user_id: doc.user_id,
            device_id: doc.device_id,
            content_size: doc.content_size,
        }
    }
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
