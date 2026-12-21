use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    Json,
    extract::{FromRequestParts, Query, State},
};
use serde::Deserialize;
use tracing::debug;

use crate::{
    app_state::AppState,
    consts::{DEFAULT_HISTORY_PAGE_SIZE, MAX_HISTORY_PAGE_SIZE},
    errors::{ErrorKind, SyncServerError},
    server::{auth::VaultContext, extractors::DocumentParam},
    vault::{
        document::{DocumentVersionWithoutContent, UploadStatus},
        ids::{VaultUpdateId, deserialize_uuid},
    },
};

#[derive(Debug, Deserialize, FromRequestParts)]
#[from_request(via(Query), rejection(SyncServerError))]
#[serde(deny_unknown_fields)]
pub struct HistoryQuery {
    before: Option<VaultUpdateId>,
    page_size: Option<usize>,
}

#[axum::debug_handler]
pub async fn document_history(
    ctx: VaultContext,
    DocumentParam { document_id }: DocumentParam,
    query: HistoryQuery,
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<DocumentVersionWithoutContent>>, SyncServerError> {
    if query.before.is_some_and(|id| id < 0) {
        return Err(ErrorKind::ClientError.error(anyhow!("before must be nonnegative")));
    }

    let page_size = query.page_size.unwrap_or(DEFAULT_HISTORY_PAGE_SIZE);
    if !(1..=MAX_HISTORY_PAGE_SIZE).contains(&page_size) {
        return Err(ErrorKind::ClientError.error(anyhow!(
            "page_size must be between 1 and {MAX_HISTORY_PAGE_SIZE}"
        )));
    }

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
        .get_document_history(&document_id, query.before, page_size)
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

    let status = read
        .get_upload_status(&document_id, query.request_id, through)
        .await?;

    Ok(Json(status))
}
