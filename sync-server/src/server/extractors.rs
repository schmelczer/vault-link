use std::sync::Arc;

use axum::{
    Json,
    extract::{FromRequest, FromRequestParts, Path, Request, rejection::JsonRejection},
    http::{StatusCode, request::Parts},
};
use serde::de::DeserializeOwned;

use crate::{app_state::AppState, errors::SyncServerError, vault::document_update::DocumentUpload};

#[derive(Debug)]
pub struct ValidatedPath<T>(pub T);

impl<S, T> FromRequestParts<S> for ValidatedPath<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Send,
{
    type Rejection = SyncServerError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Path(value) = Path::<T>::from_request_parts(parts, state)
            .await
            .map_err(|error| SyncServerError::ClientError(error.into()))?;
        Ok(Self(value))
    }
}

#[derive(Debug)]
pub struct ValidatedJson<T>(pub T);

impl<S, T> FromRequest<S> for ValidatedJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = SyncServerError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(value)) => Ok(Self(value)),
            Err(JsonRejection::JsonDataError(error)) => {
                Err(SyncServerError::UnprocessableEntity(error.into()))
            }
            Err(JsonRejection::JsonSyntaxError(error)) => {
                Err(SyncServerError::ClientError(error.into()))
            }
            Err(JsonRejection::MissingJsonContentType(error)) => {
                Err(SyncServerError::UnsupportedMediaType(error.into()))
            }
            Err(JsonRejection::BytesRejection(error)) => {
                if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
                    Err(SyncServerError::PayloadTooLarge(error.into()))
                } else {
                    Err(SyncServerError::ClientError(error.into()))
                }
            }
            Err(error) => Err(SyncServerError::ClientError(error.into())),
        }
    }
}

// Acquire admission before Axum buffers the JSON body.
impl FromRequestParts<Arc<AppState>> for DocumentUpload {
    type Rejection = SyncServerError;

    async fn from_request_parts(
        _: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        Self::admit(state).await
    }
}
