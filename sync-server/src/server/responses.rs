use anyhow::Result;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use crate::{
    app_state::database::{
        Database, HistoryCheckpoint, Transaction,
        models::{DocumentVersionWithoutContent, VaultUpdateId},
    },
    consts::HISTORY_HEADER,
};

#[derive(Debug)]
pub struct HistoryResponse<T> {
    pub body: T,
    checkpoint: HistoryCheckpoint,
}

impl<T> HistoryResponse<T> {
    pub fn new(checkpoint: HistoryCheckpoint, body: T) -> Self {
        Self { body, checkpoint }
    }

    pub async fn at(tx: &mut Transaction<'_>, event_id: VaultUpdateId, body: T) -> Result<Self> {
        let checkpoint = Database::checkpoint_at(tx, event_id).await?;
        Ok(Self { body, checkpoint })
    }
}

impl<T: IntoResponse> IntoResponse for HistoryResponse<T> {
    fn into_response(self) -> Response {
        ([(HISTORY_HEADER, self.checkpoint.to_string())], self.body).into_response()
    }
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

/// Response to an update document request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(tag = "type")]
pub enum DocumentUpdateResponse {
    /// The exact snapshot was committed, or this is its original acknowledgement.
    Accepted(DocumentVersionWithoutContent),

    /// Nothing was written. The client must incorporate this version before retrying.
    StaleBase(DocumentVersionWithoutContent),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(tag = "type")]
pub enum FileManifestUpdateResponse {
    Accepted {
        #[serde(rename = "fileManifestId")]
        #[cfg_attr(test, ts(as = "f64"))]
        file_manifest_id: VaultUpdateId,
    },
    StaleBase {
        #[serde(rename = "fileManifestId")]
        #[cfg_attr(test, ts(as = "f64"))]
        file_manifest_id: VaultUpdateId,
    },
}
