use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    Extension, Json,
    body::Bytes,
    extract::{Path, Query, State, rejection::QueryRejection},
};
use serde::Deserialize;
use tracing::debug;

use crate::{
    app_state::{
        AppState,
        database::{
            Database,
            models::{DocumentVersionWithoutContent, VaultUpdateId},
        },
    },
    consts::{DEFAULT_EVENTS_PAGE_SIZE, MAX_EVENTS_PAGE_SIZE},
    errors::SyncServerError,
    ids::CanonicalUuid,
    server::{auth::VaultContext, responses::HistoryResponse},
};

#[derive(Deserialize)]
pub(crate) struct DocumentParam {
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
    before: Option<VaultUpdateId>,
    page_size: Option<usize>,
}

#[axum::debug_handler]
pub async fn fetch_latest_document_metadata(
    Extension(ctx): Extension<VaultContext>,
    Path(DocumentParam {
        document_id: CanonicalUuid(document_id),
    }): Path<DocumentParam>,
    State(state): State<Arc<AppState>>,
) -> Result<HistoryResponse<Json<DocumentVersionWithoutContent>>, SyncServerError> {
    debug!(
        "Fetching latest document metadata for document `{document_id}` in vault `{}`",
        ctx.vault_id
    );

    let mut tx = state
        .database
        .create_readonly_transaction(&ctx.vault_id)
        .await?;

    let metadata = Database::get_latest_document_metadata(&mut tx, &document_id)
        .await?
        .ok_or_else(|| SyncServerError::NotFound(anyhow!("Document does not exist")))?;

    Ok(HistoryResponse::at(&mut tx, metadata.vault_update_id, Json(metadata)).await?)
}

#[axum::debug_handler]
pub async fn document_history(
    Extension(ctx): Extension<VaultContext>,
    Path(DocumentParam {
        document_id: CanonicalUuid(document_id),
    }): Path<DocumentParam>,
    query: Result<Query<HistoryQuery>, QueryRejection>,
    State(state): State<Arc<AppState>>,
) -> Result<HistoryResponse<Json<Vec<DocumentVersionWithoutContent>>>, SyncServerError> {
    let Query(query) = query.map_err(|error| SyncServerError::ClientError(error.into()))?;
    if query.before.is_some_and(|id| id < 0) {
        return Err(SyncServerError::ClientError(anyhow!(
            "before must be nonnegative"
        )));
    }

    let page_size = query.page_size.unwrap_or(DEFAULT_EVENTS_PAGE_SIZE);
    if !(1..=MAX_EVENTS_PAGE_SIZE).contains(&page_size) {
        return Err(SyncServerError::ClientError(anyhow!(
            "page_size must be between 1 and {MAX_EVENTS_PAGE_SIZE}"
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
    let versions =
        Database::get_document_history(&mut tx, &document_id, query.before, page_size).await?;

    if versions.is_empty()
        && (query.before.is_none()
            || Database::get_latest_document_metadata(&mut tx, &document_id)
                .await?
                .is_none())
    {
        return Err(SyncServerError::NotFound(anyhow!(
            "Document with id `{document_id}` not found"
        )));
    }

    let event_id = match versions.first() {
        Some(newest) => newest.vault_update_id,
        None => Database::get_latest_event_id(&mut tx).await?,
    };

    Ok(HistoryResponse::at(&mut tx, event_id, Json(versions)).await?)
}

#[axum::debug_handler]
pub async fn fetch_document_version_content(
    Extension(ctx): Extension<VaultContext>,
    Path(DocumentVersionParam {
        document_id: CanonicalUuid(document_id),
        vault_update_id,
    }): Path<DocumentVersionParam>,
    State(state): State<Arc<AppState>>,
) -> Result<HistoryResponse<Bytes>, SyncServerError> {
    debug!(
        "Fetching document version `{vault_update_id}` for document `{document_id}` in vault `{}`",
        ctx.vault_id
    );

    let mut tx = state
        .database
        .create_readonly_transaction(&ctx.vault_id)
        .await?;

    let content = Database::get_document_content(&mut tx, &document_id, vault_update_id)
        .await?
        .ok_or_else(|| {
            SyncServerError::NotFound(anyhow!(
                "Document `{document_id}` does not have version `{vault_update_id}`",
            ))
        })?;

    Ok(HistoryResponse::at(&mut tx, vault_update_id, content.into()).await?)
}
