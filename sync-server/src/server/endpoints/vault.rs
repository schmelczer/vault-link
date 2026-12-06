use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    Extension, Json,
    extract::{Query, State, rejection::QueryRejection},
    http::HeaderMap,
};
use serde::Deserialize;
use tracing::debug;

use crate::{
    app_state::{
        AppState,
        database::{
            Database, EventsPage, HistoryCheckpoint,
            models::{EventBatch, FileManifest, VaultSnapshot, VaultUpdateId},
        },
    },
    consts::{DEFAULT_EVENTS_PAGE_SIZE, MAX_EVENTS_PAGE_SIZE, SUPPORTED_API_VERSION},
    errors::SyncServerError,
    ids::VaultId,
    server::{
        auth::{VaultContext, authenticate_user, extract_bearer_token},
        responses::{HistoryResponse, ServerConfigResponse},
    },
};

#[axum::debug_handler]
pub async fn get_server_config(
    headers: HeaderMap,
    vault_id: VaultId,
    State(state): State<Arc<AppState>>,
) -> Result<Json<ServerConfigResponse>, SyncServerError> {
    debug!("Fetching configuration for vault `{vault_id}`");

    let is_authenticated = extract_bearer_token(&headers)
        .is_some_and(|token| authenticate_user(&state, token, &vault_id).is_ok());

    Ok(Json(ServerConfigResponse {
        server_version: env!("CARGO_PKG_VERSION").to_owned(),
        is_authenticated,
        mergeable_file_extensions: state.config.server.mergeable_file_extensions.clone(),
        supported_api_version: SUPPORTED_API_VERSION,
    }))
}

#[axum::debug_handler]
pub async fn vault_snapshot(
    Extension(ctx): Extension<VaultContext>,
    State(state): State<Arc<AppState>>,
) -> Result<HistoryResponse<Json<VaultSnapshot>>, SyncServerError> {
    debug!("Fetching vault snapshot for vault `{}`", ctx.vault_id);

    let Some(mut tx) = state
        .database
        .create_readonly_transaction_if_exists(&ctx.vault_id)
        .await?
    else {
        return Ok(HistoryResponse::new(
            HistoryCheckpoint::Empty,
            Json(VaultSnapshot {
                head_event_id: 0,
                file_manifest: FileManifest::default(),
                documents: Vec::new(),
            }),
        ));
    };
    let snapshot = Database::get_vault_snapshot(&mut tx).await?;
    Ok(HistoryResponse::at(&mut tx, snapshot.head_event_id, Json(snapshot)).await?)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EventsQuery {
    pub after: VaultUpdateId,
    pub page_size: Option<usize>,
}

#[axum::debug_handler]
pub async fn events(
    Extension(ctx): Extension<VaultContext>,
    query: Result<Query<EventsQuery>, QueryRejection>,
    State(state): State<Arc<AppState>>,
) -> Result<HistoryResponse<Json<EventBatch>>, SyncServerError> {
    let Query(query) = query.map_err(|error| SyncServerError::ClientError(error.into()))?;
    if query.after < 0 {
        return Err(SyncServerError::ClientError(anyhow!(
            "after must be nonnegative"
        )));
    }

    let page_size = query.page_size.unwrap_or(DEFAULT_EVENTS_PAGE_SIZE);
    if !(1..=MAX_EVENTS_PAGE_SIZE).contains(&page_size) {
        return Err(SyncServerError::ClientError(anyhow!(
            "page_size must be between 1 and {MAX_EVENTS_PAGE_SIZE}"
        )));
    }

    debug!(
        "Fetching events after `{}` for vault `{}`",
        query.after, ctx.vault_id
    );

    let Some(mut tx) = state
        .database
        .create_readonly_transaction_if_exists(&ctx.vault_id)
        .await?
    else {
        if query.after > 0 {
            return Err(SyncServerError::ServerHistoryChanged(anyhow!(
                "The requested event cursor {} is ahead of the vault's latest event 0. Fetch a fresh vault snapshot and reconcile pending local changes before resuming event replay.",
                query.after
            )));
        }
        return Ok(HistoryResponse::new(
            HistoryCheckpoint::Empty,
            Json(EventBatch {
                head_event_id: 0,
                end_event_id: 0,
                events: Vec::new(),
            }),
        ));
    };

    match Database::get_events_after(&mut tx, query.after, page_size).await? {
        EventsPage::Ready(batch) => {
            Ok(HistoryResponse::at(&mut tx, batch.end_event_id, Json(batch)).await?)
        }
        EventsPage::CursorAhead { head } => Err(SyncServerError::ServerHistoryChanged(anyhow!(
            "The requested event cursor {} is ahead of the vault's latest event {head}. Fetch a fresh vault snapshot and reconcile pending local changes before resuming event replay.",
            query.after
        ))),
    }
}
