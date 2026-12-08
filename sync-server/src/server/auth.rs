use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    RequestExt as _,
    extract::{Request, State},
    http::{HeaderMap, header},
    middleware::Next,
    response::Response,
};
use tracing::{debug, info};

use crate::{
    app_state::AppState,
    config::User,
    errors::SyncServerError,
    server::extractors::single_header,
    vault::ids::{UserId, VaultId},
};

#[derive(Debug, Clone)]
pub struct VaultContext {
    pub vault_id: VaultId,
    pub user_id: UserId,
}

pub fn extract_bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = single_header(headers, &header::AUTHORIZATION)
        .ok()??
        .to_str()
        .ok()?;
    let (scheme, token) = value.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then_some(token)
}

pub async fn auth_middleware(
    State(state): State<Arc<AppState>>,
    mut req: Request,
    next: Next,
) -> Result<Response, SyncServerError> {
    let token = extract_bearer_token(req.headers()).ok_or_else(|| {
        SyncServerError::Unauthenticated(anyhow!("Missing or invalid Authorization header"))
    })?;

    // Check credentials before parsing `VaultId` so unauthenticated requests
    // always receive 401 even when the vault segment is malformed.
    let user = lookup_user(&state, token)?;
    let vault_id = req.extract_parts::<VaultId>().await?;
    let user_id = authorize_user(user, &vault_id)?.clone();

    req.extensions_mut()
        .insert(VaultContext { vault_id, user_id });

    Ok(next.run(req).await)
}

pub fn authenticate_user<'a>(
    state: &'a AppState,
    token: &str,
    vault_id: &VaultId,
) -> Result<&'a UserId, SyncServerError> {
    let user = lookup_user(state, token)?;
    authorize_user(user, vault_id)
}

fn lookup_user<'a>(state: &'a AppState, token: &str) -> Result<&'a User, SyncServerError> {
    state
        .config
        .get_user(token)
        .ok_or_else(|| SyncServerError::Unauthenticated(anyhow!("Invalid token")))
}

fn authorize_user<'a>(user: &'a User, vault_id: &VaultId) -> Result<&'a UserId, SyncServerError> {
    if user.can_access(vault_id) {
        debug!(
            "User `{}` is authenticated and authorised to access vault `{vault_id}`",
            user.name
        );
        Ok(&user.name)
    } else {
        info!(
            "User `{}` is authenticated but is not authorised to access vault `{vault_id}`",
            user.name
        );
        Err(SyncServerError::PermissionDeniedError(anyhow!(
            "Permission denied for vault `{vault_id}`"
        )))
    }
}
