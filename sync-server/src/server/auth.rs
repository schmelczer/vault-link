use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    extract::FromRequestParts,
    http::{HeaderMap, header, request::Parts},
};

use crate::{
    access::AccessError,
    app_state::AppState,
    errors::{ErrorKind, SyncServerError},
    server::extractors::single_header,
    vault::ids::{UserId, VaultId},
};

#[derive(Debug)]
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

impl FromRequestParts<Arc<AppState>> for VaultContext {
    type Rejection = SyncServerError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let token = extract_bearer_token(&parts.headers).ok_or_else(|| {
            ErrorKind::Unauthenticated.error(anyhow!("Missing or invalid Authorization header"))
        })?;

        // Even a malformed vault name must return 401 without credentials.
        let user = state.access.authenticate(token)?;
        let vault_id = VaultId::from_request_parts(parts, state).await?;
        let user_id = user.authorize(&vault_id)?.clone();

        Ok(Self { vault_id, user_id })
    }
}

impl From<AccessError> for SyncServerError {
    fn from(error: AccessError) -> Self {
        match error {
            AccessError::InvalidToken => ErrorKind::Unauthenticated.error(error),
            AccessError::PermissionDenied(_) => ErrorKind::PermissionDeniedError.error(error),
        }
    }
}
