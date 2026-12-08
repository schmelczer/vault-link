use std::sync::Arc;

use axum::{
    Extension, Json,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use tracing::debug;

use crate::{
    app_state::{AppState, database::Database},
    errors::SyncServerError,
    server::auth::VaultContext,
};

#[axum::debug_handler]
pub async fn vault_snapshot(
    headers: HeaderMap,
    Extension(ctx): Extension<VaultContext>,
    State(state): State<Arc<AppState>>,
) -> Result<Response, SyncServerError> {
    debug!("Fetching vault snapshot for vault `{}`", ctx.vault_id);

    let mut tx = state
        .database
        .create_readonly_transaction(&ctx.vault_id)
        .await?;
    let (head_event_id, state_tag) = Database::get_vault_head(&mut tx).await?;
    let etag = HeaderValue::from_str(&format!("\"{state_tag}\""))
        .map_err(|error| SyncServerError::ServerError(error.into()))?;

    if if_none_match_matches(&headers, &state_tag) {
        return Ok((StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response());
    }

    let snapshot =
        Database::get_vault_snapshot_with_head(&mut tx, head_event_id, state_tag).await?;
    Ok(([(header::ETAG, etag)], Json(snapshot)).into_response())
}

fn if_none_match_matches(headers: &HeaderMap, state_tag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|raw| {
            let trimmed = raw.trim();
            if trimmed == "*" {
                return true;
            }
            let unweak = trimmed.strip_prefix("W/").unwrap_or(trimmed);
            let unquoted = unweak
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(unweak);
            unquoted == state_tag
        })
}
