use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    Json,
    body::Bytes,
    extract::{
        FromRequest, FromRequestParts, Path, Query, Request,
        rejection::{BytesRejection, JsonRejection},
    },
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header, request::Parts},
};
use serde::{Deserialize, de::DeserializeOwned};

use crate::{
    app_state::AppState,
    consts::DEVICE_ID_HEADER_NAME,
    errors::SyncServerError,
    protocol::http::PutDocument,
    vault::ids::{DocumentId, VaultId, VaultUpdateId, deserialize_uuid},
};

#[derive(Debug)]
pub struct DuplicateHeader;

pub fn single_header<'a>(
    headers: &'a HeaderMap,
    name: &HeaderName,
) -> Result<Option<&'a HeaderValue>, DuplicateHeader> {
    let mut values = headers.get_all(name).iter();
    let first = values.next();
    if values.next().is_some() {
        return Err(DuplicateHeader);
    }
    Ok(first)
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

#[derive(Debug, Clone)]
pub struct DeviceIdHeader(pub String);

impl DeviceIdHeader {
    fn parse(headers: &HeaderMap) -> Result<Self, SyncServerError> {
        let value = single_header(headers, &DEVICE_ID_HEADER_NAME)
            .map_err(|DuplicateHeader| {
                SyncServerError::ClientError(anyhow!(
                    "Multiple {DEVICE_ID_HEADER_NAME} headers are not allowed"
                ))
            })?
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

#[derive(Debug, Deserialize)]
pub struct DocumentParam {
    #[serde(deserialize_with = "deserialize_uuid")]
    pub document_id: DocumentId,
}

#[derive(Debug, Deserialize)]
pub struct DocumentVersionParam {
    #[serde(deserialize_with = "deserialize_uuid")]
    pub document_id: DocumentId,
    pub vault_update_id: VaultUpdateId,
}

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
pub struct ValidatedQuery<T>(pub T);

impl<S, T> FromRequestParts<S> for ValidatedQuery<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Send,
{
    type Rejection = SyncServerError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Query(value) = Query::<T>::from_request_parts(parts, state)
            .await
            .map_err(|error| SyncServerError::ClientError(error.into()))?;
        Ok(Self(value))
    }
}

/// Acquires upload admission before buffering the request body and offloads
/// JSON deserialization to Tokio's blocking pool while keeping admission held.
#[derive(Debug)]
pub struct DocumentUpload {
    pub permit: tokio::sync::OwnedSemaphorePermit,
    pub body: PutDocument,
}

impl FromRequest<Arc<AppState>> for DocumentUpload {
    type Rejection = SyncServerError;

    async fn from_request(req: Request, state: &Arc<AppState>) -> Result<Self, Self::Rejection> {
        if !is_json_content_type(req.headers()) {
            return Err(SyncServerError::UnsupportedMediaType(anyhow!(
                "Expected request with `Content-Type: application/json`"
            )));
        }

        let permit = state
            .upload_slots
            .clone()
            .acquire_owned()
            .await
            .map_err(anyhow::Error::from)?;
        let bytes = Bytes::from_request(req, state)
            .await
            .map_err(map_bytes_rejection)?;

        tokio::task::spawn_blocking(move || {
            let Json(body) = Json::<PutDocument>::from_bytes(&bytes).map_err(map_json_rejection)?;
            Ok::<_, SyncServerError>(Self { permit, body })
        })
        .await?
    }
}

fn is_json_content_type(headers: &HeaderMap) -> bool {
    let Some(content_type) = headers.get(header::CONTENT_TYPE) else {
        return false;
    };
    let Ok(content_type) = content_type.to_str() else {
        return false;
    };

    let essence = content_type
        .split_once(';')
        .map_or(content_type, |(essence, _)| essence)
        .trim();

    let Some((ty, subtype)) = essence.split_once('/') else {
        return false;
    };

    ty.eq_ignore_ascii_case("application")
        && (subtype.eq_ignore_ascii_case("json")
            || subtype.rsplit_once('+').is_some_and(|(prefix, suffix)| {
                !prefix.is_empty() && suffix.eq_ignore_ascii_case("json")
            }))
}

fn map_json_rejection(error: JsonRejection) -> SyncServerError {
    match error {
        JsonRejection::JsonDataError(error) => SyncServerError::UnprocessableEntity(error.into()),
        JsonRejection::JsonSyntaxError(error) => SyncServerError::ClientError(error.into()),
        JsonRejection::MissingJsonContentType(error) => {
            SyncServerError::UnsupportedMediaType(error.into())
        }
        JsonRejection::BytesRejection(error) => map_bytes_rejection(error),
        error => SyncServerError::ClientError(error.into()),
    }
}

fn map_bytes_rejection(error: BytesRejection) -> SyncServerError {
    if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
        SyncServerError::PayloadTooLarge(error.into())
    } else {
        SyncServerError::ClientError(error.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_json_content_types() {
        for valid in [
            "application/json",
            "APPLICATION/JSON",
            "application/json; charset=utf-8",
            "application/problem+json",
            "application/vnd.api+json; charset=utf-8",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, valid.parse().unwrap());
            assert!(is_json_content_type(&headers), "rejected {valid}");
        }

        let empty = HeaderMap::new();
        assert!(!is_json_content_type(&empty));

        for invalid in [
            "text/plain",
            "text/json",
            "application/+json",
            "application / json",
            "application/json-patch",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, invalid.parse().unwrap());
            assert!(!is_json_content_type(&headers), "accepted {invalid}");
        }
    }
}
