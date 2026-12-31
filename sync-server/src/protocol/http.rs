use serde::{Deserialize, Serialize};

use crate::vault::{
    document::VaultDocument,
    ids::{DeviceId, DocumentId, VaultUpdateId, deserialize_uuid},
};

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct PutDocument {
    #[serde(deserialize_with = "deserialize_uuid")]
    pub request_id: uuid::Uuid,
    pub device_id: DeviceId,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub parent_version_id: Option<VaultUpdateId>,
    pub base_state_tag: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub path: Option<String>,
    // Deletion event to restore into a new document, without a file upload.
    #[cfg_attr(test, ts(optional))]
    pub restore_from: Option<VaultUpdateId>,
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

    /// This attempt wrote nothing. Fetch a fresh snapshot and reconcile.
    /// For content retries, use upload-status to check for a superseded commit.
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

    // Short cursor leases require a refresh before the default heartbeat.
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor_heartbeat_ms: Option<u32>,

    // Receipt queries can also verify metadata-only updates.
    #[cfg_attr(test, ts(optional))]
    pub metadata_receipts: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SerializedError {
    pub error_type: crate::errors::ErrorKind,
    pub message: String,
    pub causes: Vec<String>,
}
