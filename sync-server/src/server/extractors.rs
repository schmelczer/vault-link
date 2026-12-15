use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    Json,
    body::Bytes,
    extract::{
        FromRequest, FromRequestParts, Path, Request,
        rejection::{BytesRejection, JsonRejection, PathRejection, QueryRejection},
    },
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header, request::Parts},
};
use serde::Deserialize;

use crate::{
    app_state::AppState,
    consts::DEVICE_ID_HEADER_NAME,
    errors::{ErrorKind, SyncServerError},
    protocol::http::PutDocument,
    vault::{
        document_update::Upload,
        ids::{DeviceId, DocumentId, UserId, VaultId, VaultUpdateId, deserialize_uuid},
    },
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
    vault_id: VaultId,
}

impl<S: Send + Sync> FromRequestParts<S> for VaultId {
    type Rejection = SyncServerError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Path(raw) = Path::<RawVaultParam>::from_request_parts(parts, state).await?;

        Ok(raw.vault_id)
    }
}

fn device_id(headers: &HeaderMap) -> Result<DeviceId, SyncServerError> {
    let value = single_header(headers, &DEVICE_ID_HEADER_NAME)
        .map_err(|DuplicateHeader| {
            ErrorKind::ClientError.error(anyhow!(
                "Multiple {DEVICE_ID_HEADER_NAME} headers are not allowed"
            ))
        })?
        .ok_or_else(|| ErrorKind::ClientError.error(anyhow!("Missing Device-Id header")))?;

    let id = value
        .to_str()
        .map_err(|_| ErrorKind::ClientError.error(anyhow!("Invalid Device-Id header")))?;

    if id.trim().is_empty() {
        return Err(ErrorKind::ClientError.error(anyhow!("Device-Id header must not be empty")));
    }

    Ok(id.to_owned())
}

#[derive(Debug, Deserialize, FromRequestParts)]
#[from_request(via(Path), rejection(SyncServerError))]
pub struct DocumentParam {
    #[serde(deserialize_with = "deserialize_uuid")]
    pub document_id: DocumentId,
}

#[derive(Debug, Deserialize, FromRequestParts)]
#[from_request(via(Path), rejection(SyncServerError))]
pub struct DocumentVersionParam {
    #[serde(deserialize_with = "deserialize_uuid")]
    pub document_id: DocumentId,
    pub vault_update_id: VaultUpdateId,
}

impl From<PathRejection> for SyncServerError {
    fn from(error: PathRejection) -> Self {
        ErrorKind::ClientError.error(error)
    }
}

impl From<QueryRejection> for SyncServerError {
    fn from(error: QueryRejection) -> Self {
        ErrorKind::ClientError.error(error)
    }
}

/// Acquires upload admission before buffering the request body and offloads
/// JSON deserialization to Tokio's blocking pool while keeping admission held.
#[derive(Debug)]
pub struct DocumentUpload {
    permit: tokio::sync::OwnedSemaphorePermit,
    bytes: Bytes,
    device: DeviceId,
}

impl FromRequest<Arc<AppState>> for DocumentUpload {
    type Rejection = SyncServerError;

    async fn from_request(req: Request, state: &Arc<AppState>) -> Result<Self, Self::Rejection> {
        let device = device_id(req.headers())?;
        if !is_json_content_type(req.headers()) {
            return Err(ErrorKind::UnsupportedMediaType.error(anyhow!(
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

        Ok(Self {
            permit,
            bytes,
            device,
        })
    }
}

impl DocumentUpload {
    pub async fn parse(
        self,
        document_id: DocumentId,
        user: UserId,
    ) -> Result<Upload, SyncServerError> {
        tokio::task::spawn_blocking(move || {
            let Json(body) =
                Json::<PutDocument>::from_bytes(&self.bytes).map_err(map_json_rejection)?;
            drop(self.bytes);
            Upload::parse(body, document_id, user, self.device, self.permit)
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
    if error.status() == StatusCode::UNPROCESSABLE_ENTITY {
        ErrorKind::UnprocessableEntity.error(error)
    } else {
        ErrorKind::ClientError.error(error)
    }
}

fn map_bytes_rejection(error: BytesRejection) -> SyncServerError {
    if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
        ErrorKind::PayloadTooLarge.error(error)
    } else {
        ErrorKind::ClientError.error(error)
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
