use std::sync::Arc;

use axum::{Json, extract::State, http::HeaderMap};
use tracing::debug;

use crate::{
    app_state::AppState, consts::SUPPORTED_API_VERSION, protocol::http::ServerConfigResponse,
    server::auth::extract_bearer_token, vault::ids::VaultId,
};

#[axum::debug_handler]
pub async fn get_server_config(
    headers: HeaderMap,
    vault_id: VaultId,
    State(state): State<Arc<AppState>>,
) -> Json<ServerConfigResponse> {
    debug!("Fetching configuration for vault `{vault_id}`");

    let is_authenticated = extract_bearer_token(&headers)
        .is_some_and(|token| state.access.check(token, &vault_id).is_ok());

    Json(ServerConfigResponse {
        server_version: env!("CARGO_PKG_VERSION").to_owned(),
        is_authenticated,
        mergeable_file_extensions: state.config.mergeable_file_extensions.clone(),
        cursor_heartbeat_ms: u32::try_from(state.config.cursor_timeout.as_millis() / 2)
            .ok()
            .filter(|ms| *ms < 15_000)
            .map(|ms| ms.max(1)),
        metadata_receipts: Some(true),
        supported_api_version: SUPPORTED_API_VERSION,
    })
}
