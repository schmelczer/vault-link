use std::sync::Arc;

use axum::{Json, extract::State, http::HeaderMap};
use tracing::debug;

use crate::{
    app_state::AppState,
    consts::SUPPORTED_API_VERSION,
    errors::SyncServerError,
    protocol::http::ServerConfigResponse,
    server::auth::{authenticate_user, extract_bearer_token},
    vault::ids::VaultId,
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
