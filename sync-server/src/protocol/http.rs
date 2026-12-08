use reconcile_text::NumberOrText;
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

use crate::vault::ids::{
    CanonicalUuid, DeviceId, DocumentId, UserId, VaultUpdateId, deserialize_uuid,
};

#[derive(Debug, Deserialize)]
pub struct RawVaultParam {
    pub vault_id: String,
}

#[derive(Deserialize)]
pub struct DocumentParam {
    pub document_id: CanonicalUuid,
}

#[derive(Deserialize)]
pub struct DocumentVersionParam {
    pub document_id: CanonicalUuid,
    pub vault_update_id: VaultUpdateId,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HistoryQuery {
    pub before: Option<VaultUpdateId>,
    pub page_size: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct DocumentVersionWithoutContent {
    pub vault_update_id: VaultUpdateId,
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
    pub documents: Vec<VaultDocument>,
}

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct PutDocument {
    #[serde(deserialize_with = "deserialize_uuid")]
    pub request_id: uuid::Uuid,
    pub parent_version_id: Option<VaultUpdateId>,
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub content: Option<PushContent>,
}

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "type", content = "value")]
#[serde(deny_unknown_fields)]
pub enum PushContent {
    Snapshot(String),
    Diff(#[cfg_attr(test, ts(type = "Array<number | string>"))] Vec<NumberOrText>),
}

/// Response to a unified document create / edit / rename / delete request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum DocumentUpdateResponse {
    /// The create, edit, or rename was committed (or replayed).
    Accepted {
        document: VaultDocument,
        state_tag: String,
    },

    /// The delete was committed (or replayed).
    Deleted {
        document_id: DocumentId,
        vault_update_id: VaultUpdateId,
        state_tag: String,
    },

    /// Nothing was written (stale parentVersionId or path collision).
    /// The client should fetch `/vault-snapshot` and reconcile before retrying.
    Conflict { head_event_id: VaultUpdateId },
}

/// Server configuration and authentication status.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ServerConfigResponse {
    /// Semantic version of the server.
    pub server_version: String,

    /// Whether the client is authenticated based on the sent Authorization
    /// header.
    pub is_authenticated: bool,

    /// List of file extensions that are allowed to be merged.
    pub mergeable_file_extensions: Vec<String>,

    /// API version that must match exactly between the client
    /// and server.
    pub supported_api_version: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SerializedError {
    pub error_type: &'static str,
    pub message: String,
    pub causes: Vec<String>,
}
