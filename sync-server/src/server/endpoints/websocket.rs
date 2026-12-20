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
    app_state::AppState,
    consts::MAX_SOCKET_MESSAGE_BYTES,
    errors::{ErrorKind, SyncServerError},
    server::websocket,
    vault::ids::VaultId,
};

#[axum::debug_handler]
pub async fn websocket_handler(
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
    headers: HeaderMap,
    uri: Uri,
    vault_id: VaultId,
    State(state): State<Arc<AppState>>,
) -> Result<Response, SyncServerError> {
    let ws = ws.map_err(|error| ErrorKind::ClientError.error(error))?;
    debug!("Upgrading WebSocket connection for vault `{vault_id}`");

    if !state
        .config
        .cors_allowed_origins
        .allows_websocket_origin(&headers, &uri)
    {
        return Err(
            ErrorKind::PermissionDeniedError.error(anyhow!("WebSocket origin is not allowed"))
        );
    }

    let Some(connection) = state.vault_hubs.try_admit(&vault_id) else {
        return Err(ErrorKind::TooManyRequests.error(anyhow!("Vault connection limit reached")));
    };

    let shutdown = state.shutdown.subscribe();

    Ok(ws
        .max_frame_size(MAX_SOCKET_MESSAGE_BYTES)
        .max_message_size(MAX_SOCKET_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            websocket::serve_connection(state, socket, vault_id, connection, shutdown).await;
        }))
}
