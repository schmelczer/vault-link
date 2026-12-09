use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    RequestExt as _,
    extract::{Request, State},
    http::{HeaderMap, header},
    middleware::Next,
    response::Response,
};

use crate::{
    access::AccessError,
    app_state::AppState,
    errors::{ErrorKind, SyncServerError},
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
        ErrorKind::Unauthenticated.error(anyhow!("Missing or invalid Authorization header"))
    })?;

    // Check credentials before parsing `VaultId` so unauthenticated requests
    // always receive 401 even when the vault segment is malformed.
    let user = state.access.authenticate(token)?;
    let vault_id = req.extract_parts::<VaultId>().await?;
    let user_id = user.authorize(&vault_id)?.clone();

    req.extensions_mut()
        .insert(VaultContext { vault_id, user_id });

    Ok(next.run(req).await)
}

impl From<AccessError> for SyncServerError {
    fn from(error: AccessError) -> Self {
        match error {
            AccessError::InvalidToken => ErrorKind::Unauthenticated.error(error),
            AccessError::PermissionDenied(_) => ErrorKind::PermissionDeniedError.error(error),
        }
    }
}
