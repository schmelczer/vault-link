use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    Json,
    extract::{FromRequestParts, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use tracing::debug;

use crate::{
    app_state::AppState,
    consts::MAX_HISTORY_PAGE_SIZE,
    errors::{ErrorKind, SyncServerError},
    server::{auth::VaultContext, extractors::DocumentParam},
    storage::VaultRead,
    vault::{
        document::{HistoryVersion, TrashPage, UploadStatus},
        ids::{DocumentId, VaultUpdateId, deserialize_uuid},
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
) -> Result<Json<Vec<HistoryVersion>>, SyncServerError> {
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
    let (status, _) = query.read(tx.queries(), document_id).await?;

    Ok(Json(status))
}

// The same writer lock guards both this decision and the final PUT precondition.
// An accepted PUT after the snapshot needs a fresh scan before we apply its base.
pub async fn resolve_upload(
    ctx: VaultContext,
    DocumentParam { document_id }: DocumentParam,
    query: UploadStatusQuery,
    State(state): State<Arc<AppState>>,
) -> Result<Response, SyncServerError> {
    let mut tx = state
        .database
        .create_write_transaction(&ctx.vault_id)
        .await?;
    let (status, through) = query.read(tx.queries(), document_id).await?;

    if status.version.is_none() {
        if let Some((event, _)) = tx
            .queries()
            .find_event_by_request_id(query.request_id)
            .await?
        {
            if event.event_id > through {
                return Ok(StatusCode::NO_CONTENT.into_response());
            }

            return Err(
                ErrorKind::ClientError.error(anyhow!("Request belongs to a different operation"))
            );
        }

        tx.cancel_upload(query.request_id).await?;
    }

    tx.commit().await?;

    Ok(Json(status).into_response())
}

impl UploadStatusQuery {
    async fn read(
        &self,
        mut read: VaultRead<'_>,
        document_id: DocumentId,
    ) -> Result<(UploadStatus, VaultUpdateId), SyncServerError> {
        let through = read
            .resolve_state_tag(&self.base_state_tag, 0)
            .await?
            .ok_or_else(|| ErrorKind::HistoryReset.error(anyhow!("Refresh the vault snapshot.")))?;

        let status = read
            .get_upload_status(&document_id, self.request_id, through)
            .await?;

        Ok((status, through))
    }
}
