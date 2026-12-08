use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    Extension, Json,
    extract::{Query, State, rejection::QueryRejection},
};
use tracing::debug;

use crate::{
    app_state::{AppState, database::Database},
    consts::{DEFAULT_HISTORY_PAGE_SIZE, MAX_HISTORY_PAGE_SIZE},
    errors::SyncServerError,
    protocol::http::{DocumentParam, DocumentVersionWithoutContent, HistoryQuery},
    server::{auth::VaultContext, extractors::ValidatedPath},
    vault::ids::CanonicalUuid,
};

#[axum::debug_handler]
pub async fn document_history(
    Extension(ctx): Extension<VaultContext>,
    ValidatedPath(DocumentParam {
        document_id: CanonicalUuid(document_id),
    }): ValidatedPath<DocumentParam>,
    query: Result<Query<HistoryQuery>, QueryRejection>,
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<DocumentVersionWithoutContent>>, SyncServerError> {
    let Query(query) = query.map_err(|error| SyncServerError::ClientError(error.into()))?;
    if query.before.is_some_and(|id| id < 0) {
        return Err(SyncServerError::ClientError(anyhow!(
            "before must be nonnegative"
        )));
    }

    let page_size = query.page_size.unwrap_or(DEFAULT_HISTORY_PAGE_SIZE);
    if !(1..=MAX_HISTORY_PAGE_SIZE).contains(&page_size) {
        return Err(SyncServerError::ClientError(anyhow!(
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
    let versions =
        Database::get_document_history(&mut tx, &document_id, query.before, page_size).await?;

    if versions.is_empty()
        && (query.before.is_none()
            || !Database::has_document_history(&mut tx, &document_id).await?)
    {
        return Err(SyncServerError::NotFound(anyhow!(
            "Document with id `{document_id}` not found"
        )));
    }

    Ok(Json(versions))
}
