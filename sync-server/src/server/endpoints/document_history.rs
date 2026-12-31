use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    Json,
    extract::{FromRequestParts, Query, State},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tracing::debug;

use crate::{
    app_state::AppState,
    consts::MAX_HISTORY_PAGE_SIZE,
    errors::{ErrorKind, SyncServerError},
    server::{auth::VaultContext, extractors::DocumentParam},
    vault::{
        document::{DocumentVersionWithoutContent, TrashPage, UploadStatus},
        ids::{VaultUpdateId, deserialize_uuid},
    },
};

#[derive(Debug, Deserialize, FromRequestParts)]
#[from_request(via(Query), rejection(SyncServerError))]
#[serde(deny_unknown_fields)]
pub struct HistoryQuery {
    before: Option<VaultUpdateId>,
    page_size: usize,
}

impl HistoryQuery {
    fn validate(&self) -> Result<(), SyncServerError> {
        if self.before.is_some_and(|id| id < 0) {
            return Err(ErrorKind::ClientError.error(anyhow!("before must be nonnegative")));
        }

        if !(1..=MAX_HISTORY_PAGE_SIZE).contains(&self.page_size) {
            return Err(ErrorKind::ClientError.error(anyhow!(
                "page_size must be between 1 and {MAX_HISTORY_PAGE_SIZE}"
            )));
        }

        Ok(())
    }
}

pub async fn recently_deleted(
    ctx: VaultContext,
    query: HistoryQuery,
    State(state): State<Arc<AppState>>,
) -> Result<Json<TrashPage>, SyncServerError> {
    query.validate()?;

    let mut tx = state
        .database
        .create_readonly_transaction(&ctx.vault_id)
        .await?;
    let page = tx
        .queries()
        .get_trash(
            query.before,
            query.page_size,
            state.config.trash_retention_days,
        )
        .await?;

    Ok(Json(page))
}

#[axum::debug_handler]
pub async fn document_history(
    ctx: VaultContext,
    DocumentParam { document_id }: DocumentParam,
    query: HistoryQuery,
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<DocumentVersionWithoutContent>>, SyncServerError> {
    query.validate()?;

    debug!(
        "Fetching history for document `{document_id}` in vault `{}`",
        ctx.vault_id
    );

    let mut tx = state
        .database
        .create_readonly_transaction(&ctx.vault_id)
        .await?;
    let versions = tx
        .queries()
        .get_document_history(&document_id, query.before, query.page_size)
        .await?;

    if versions.is_empty()
        && (query.before.is_none() || !tx.queries().has_document_history(&document_id).await?)
    {
        return Err(
            ErrorKind::NotFound.error(anyhow!("Document with id `{document_id}` not found"))
        );
    }

    Ok(Json(versions))
}

#[derive(Debug, Deserialize, FromRequestParts)]
#[from_request(via(Query), rejection(SyncServerError))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UploadStatusQuery {
    #[serde(deserialize_with = "deserialize_uuid")]
    request_id: uuid::Uuid,
    base_state_tag: String,
    rename_path: Option<String>,
    parent_version_id: Option<VaultUpdateId>,
}

pub async fn upload_status(
    ctx: VaultContext,
    DocumentParam { document_id }: DocumentParam,
    query: UploadStatusQuery,
    State(state): State<Arc<AppState>>,
) -> Result<Json<UploadStatus>, SyncServerError> {
    let mut tx = state
        .database
        .create_readonly_transaction(&ctx.vault_id)
        .await?;
    let mut read = tx.queries();

    let through = read
        .resolve_state_tag(&query.base_state_tag, 0)
        .await?
        .ok_or_else(|| ErrorKind::HistoryReset.error(anyhow!("Refresh the vault snapshot.")))?;

    let mut status = read
        .get_upload_status(&document_id, query.request_id, through)
        .await?;

    // Metadata-only events have no documents row. Verify the original
    // operation against its receipt even if the live row was later deleted.
    match (query.rename_path, query.parent_version_id) {
        (path, Some(parent)) => {
            status.version = None;

            if let Some((event, fingerprint)) =
                read.find_event_by_request_id(query.request_id).await?
                && event.event_id <= through
            {
                let operation = serde_json::to_vec(&(document_id, parent, path, ()))
                    .map_err(anyhow::Error::from)?;

                if fingerprint == Sha256::digest(operation).as_slice() {
                    status.version = Some(event.event_id);
                }
            }
        }
        (None, None) => {}
        _ => {
            return Err(ErrorKind::ClientError.error(anyhow!("A rename needs a parent.")));
        }
    }

    Ok(Json(status))
}
