use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    extract::{
        State,
        ws::{WebSocketUpgrade, rejection::WebSocketUpgradeRejection},
    },
    http::{HeaderMap, Uri},
    response::Response,
};
use tracing::debug;

use crate::{
    app_state::AppState, consts::MAX_SOCKET_MESSAGE_BYTES, errors::SyncServerError,
    server::websocket, vault::ids::VaultId,
};

#[axum::debug_handler]
pub async fn websocket_handler(
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
    headers: HeaderMap,
    uri: Uri,
    vault_id: VaultId,
    State(state): State<Arc<AppState>>,
) -> Result<Response, SyncServerError> {
    let ws = ws.map_err(|error| SyncServerError::ClientError(error.into()))?;
    debug!("Upgrading WebSocket connection for vault `{vault_id}`");

    if !state
        .config
        .server
        .cors_allowed_origins
        .allows_websocket_origin(&headers, &uri)
    {
        return Err(SyncServerError::PermissionDeniedError(anyhow!(
            "WebSocket origin is not allowed"
        )));
    }

    let Some(connection) = state.vaults.try_admit(&vault_id) else {
        return Err(SyncServerError::TooManyRequests(anyhow!(
            "Vault connection limit reached"
        )));
    };

    let task_guard = state.shutdown.track_task();
    Ok(ws
        .max_frame_size(MAX_SOCKET_MESSAGE_BYTES)
        .max_message_size(MAX_SOCKET_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            let _task_guard = task_guard;
            websocket::serve_connection(state, socket, vault_id, connection).await;
        }))
}
