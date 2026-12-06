use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    RequestExt as _,
    extract::{FromRequestParts, Path, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, header, request::Parts},
    middleware::Next,
    response::Response,
};
use serde::Deserialize;
use tracing::{debug, info};

use crate::{
    app_state::{AppState, database::HistoryCheckpoint},
    config::User,
    consts::{DEVICE_ID_HEADER_NAME, HISTORY_HEADER},
    errors::SyncServerError,
    ids::{UserId, VaultId},
};

#[derive(Debug, Clone)]
pub struct VaultContext {
    pub vault_id: VaultId,
    pub user_id: UserId,
}

#[derive(Debug, Deserialize)]
struct RawVaultParam {
    vault_id: String,
}

impl<S: Send + Sync> FromRequestParts<S> for VaultId {
    type Rejection = SyncServerError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Path(raw) = Path::<RawVaultParam>::from_request_parts(parts, state)
            .await
            .map_err(|error| SyncServerError::ClientError(error.into()))?;

        Self::parse(&raw.vault_id).map_err(SyncServerError::ClientError)
    }
}

fn single_header<'a>(
    headers: &'a HeaderMap,
    name: &HeaderName,
) -> Result<Option<&'a HeaderValue>, SyncServerError> {
    let mut values = headers.get_all(name).iter();
    let first = values.next();
    if values.next().is_some() {
        return Err(SyncServerError::ClientError(anyhow!(
            "Multiple {name} headers are not allowed"
        )));
    }
    Ok(first)
}

#[derive(Debug, Clone)]
pub struct DeviceIdHeader(pub String);

impl DeviceIdHeader {
    fn parse(headers: &HeaderMap) -> Result<Self, SyncServerError> {
        let value = single_header(headers, &DEVICE_ID_HEADER_NAME)?
            .ok_or_else(|| SyncServerError::ClientError(anyhow!("Missing Device-Id header")))?;

        let id = value
            .to_str()
            .map_err(|_| SyncServerError::ClientError(anyhow!("Invalid Device-Id header")))?;

        if id.trim().is_empty() {
            return Err(SyncServerError::ClientError(anyhow!(
                "Device-Id header must not be empty"
            )));
        }

        Ok(Self(id.to_owned()))
    }
}

impl<S: Send + Sync> FromRequestParts<S> for DeviceIdHeader {
    type Rejection = SyncServerError;

    fn from_request_parts(
        parts: &mut Parts,
        _: &S,
    ) -> impl Future<Output = Result<Self, Self::Rejection>> + Send {
        std::future::ready(Self::parse(&parts.headers))
    }
}

pub fn extract_bearer_token(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let value = values.next()?.to_str().ok()?;
    if values.next().is_some() {
        return None;
    }
    let (scheme, token) = value.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then_some(token)
}

pub async fn auth_and_history_middleware(
    State(state): State<Arc<AppState>>,
    mut req: Request,
    next: Next,
) -> Result<Response, SyncServerError> {
    let token = extract_bearer_token(req.headers()).ok_or_else(|| {
        SyncServerError::Unauthenticated(anyhow!("Missing or invalid Authorization header"))
    })?;

    let user = state
        .config
        .get_user(token)
        .ok_or_else(|| SyncServerError::Unauthenticated(anyhow!("Invalid token")))?;
    let vault_id = req.extract_parts::<VaultId>().await?;
    let user_id = authorize_user(user, &vault_id)?.clone();

    // A restore happens while the server is stopped. Validate before executing
    // any old request, including retries whose numeric parent IDs were reused.
    if let Some(checkpoint) = single_header(req.headers(), &HISTORY_HEADER)? {
        let checkpoint = checkpoint
            .to_str()
            .map_err(|error| SyncServerError::ClientError(error.into()))?;

        let exists = match HistoryCheckpoint::parse(checkpoint) {
            Some(checkpoint) => {
                state
                    .database
                    .contains_checkpoint(&vault_id, &checkpoint)
                    .await?
            }
            None => false,
        };
        if !exists {
            return Err(SyncServerError::ServerHistoryChanged(anyhow!(
                "The server could not find your saved checkpoint in this vault's history. \
                 This can happen after restoring a backup. Fetch a fresh vault snapshot and \
                 reconcile pending local changes before retrying."
            )));
        }
    }

    req.extensions_mut()
        .insert(VaultContext { vault_id, user_id });

    Ok(next.run(req).await)
}

pub fn authenticate_user<'a>(
    state: &'a AppState,
    token: &str,
    vault_id: &VaultId,
) -> Result<&'a UserId, SyncServerError> {
    let user = state
        .config
        .get_user(token)
        .ok_or_else(|| SyncServerError::Unauthenticated(anyhow!("Invalid token")))?;

    authorize_user(user, vault_id)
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
