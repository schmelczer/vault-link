use std::sync::Arc;

use anyhow::anyhow;
use axum::{Extension, Json, extract::State};
use serde::Deserialize;
use tracing::debug;

use crate::{
    app_state::AppState,
    consts::{DEFAULT_HISTORY_PAGE_SIZE, MAX_HISTORY_PAGE_SIZE},
    errors::{ErrorKind, SyncServerError},
    server::{
        auth::VaultContext,
        extractors::{DocumentParam, ValidatedPath, ValidatedQuery},
    },
    vault::document::DocumentVersionWithoutContent,
    vault::ids::VaultUpdateId,
};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HistoryQuery {
    before: Option<VaultUpdateId>,
    page_size: Option<usize>,
}

#[axum::debug_handler]
pub async fn document_history(
    Extension(ctx): Extension<VaultContext>,
    ValidatedPath(DocumentParam { document_id }): ValidatedPath<DocumentParam>,
    ValidatedQuery(query): ValidatedQuery<HistoryQuery>,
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
