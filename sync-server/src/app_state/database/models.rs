use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

use crate::ids::UserId;

pub type VaultUpdateId = i64;
pub type DocumentId = uuid::Uuid;
pub type DeviceId = String;
pub type FileManifestEntries = BTreeMap<DocumentId, String>;

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct StoredDocumentVersion {
    pub vault_update_id: VaultUpdateId,
    #[sqlx(try_from = "uuid::fmt::Hyphenated")]
    pub document_id: DocumentId,
    pub updated_date: DateTime<Utc>,
    pub user_id: UserId,
    pub device_id: DeviceId,
    pub content: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct DocumentVersionWithoutContent {
    #[cfg_attr(test, ts(as = "f64"))]
    pub vault_update_id: VaultUpdateId,
    #[sqlx(try_from = "uuid::fmt::Hyphenated")]
    pub document_id: DocumentId,
    pub updated_date: DateTime<Utc>,
    pub user_id: UserId,
    pub device_id: DeviceId,
    #[sqlx(try_from = "i64")]
    pub content_size: usize,
}

impl From<&StoredDocumentVersion> for DocumentVersionWithoutContent {
    fn from(v: &StoredDocumentVersion) -> Self {
        Self {
            vault_update_id: v.vault_update_id,
            document_id: v.document_id,
            updated_date: v.updated_date,
            user_id: v.user_id.clone(),
            device_id: v.device_id.clone(),
            content_size: v.content.len(),
        }
    }
}

impl From<StoredDocumentVersion> for DocumentVersionWithoutContent {
    fn from(v: StoredDocumentVersion) -> Self {
        Self::from(&v)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct FileManifest {
    #[cfg_attr(test, ts(as = "f64"))]
    pub file_manifest_id: VaultUpdateId,
    #[cfg_attr(test, ts(type = "Record<string, string>"))]
    pub entries: FileManifestEntries,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    #[cfg_attr(test, ts(optional, as = "Option<BTreeSet<String>>"))]
    pub directories: BTreeSet<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub user_id: Option<UserId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub device_id: Option<DeviceId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct FileManifestDelta {
    #[cfg_attr(test, ts(as = "f64"))]
    pub file_manifest_id: VaultUpdateId,
    #[cfg_attr(test, ts(as = "f64"))]
    pub parent_file_manifest_id: VaultUpdateId,
    #[cfg_attr(test, ts(type = "Record<string, string | null>"))]
    pub changes: BTreeMap<DocumentId, Option<String>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[cfg_attr(test, ts(optional, as = "Option<BTreeMap<String, bool>>"))]
    pub directory_changes: BTreeMap<String, bool>,
    pub user_id: UserId,
    pub device_id: DeviceId,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum VaultEvent {
    Content {
        document: DocumentVersionWithoutContent,
    },
    FileManifest {
        #[serde(rename = "fileManifest")]
        #[cfg_attr(test, ts(rename = "fileManifest"))]
        file_manifest: FileManifestDelta,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct EventRecord {
    #[cfg_attr(test, ts(as = "f64"))]
    pub event_id: VaultUpdateId,
    pub request_id: uuid::Uuid,
    #[serde(flatten)]
    pub event: VaultEvent,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct VaultSnapshot {
    #[cfg_attr(test, ts(as = "f64"))]
    pub head_event_id: VaultUpdateId,
    pub file_manifest: FileManifest,
    pub documents: Vec<DocumentVersionWithoutContent>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct EventBatch {
    #[cfg_attr(test, ts(as = "f64"))]
    pub head_event_id: VaultUpdateId,

    /// Last event in this page; `head_event_id` is the vault's current head.
    #[cfg_attr(test, ts(as = "f64"))]
    pub end_event_id: VaultUpdateId,

    pub events: Vec<EventRecord>,
}
