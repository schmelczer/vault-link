use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    Json,
    body::to_bytes,
    extract::{
        FromRequest, FromRequestParts, Path, Request,
        rejection::{JsonRejection, PathRejection, QueryRejection},
    },
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header, request::Parts},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;

use crate::{
    app_state::AppState,
    consts::{DEVICE_ID_HEADER_NAME, HASH_HEADER, METADATA_HEADER},
    errors::{ErrorKind, SyncServerError},
    protocol::http::PutDocument,
    vault::{
        document_update::{StagedContent, Upload},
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

/// Hold admission from the first byte through the write transaction.
#[derive(Debug)]
pub struct DocumentUpload {
    permit: tokio::sync::OwnedSemaphorePermit,
    metadata: PutDocument,
    content: Option<StagedContent>,
    device: DeviceId,
}

impl FromRequest<Arc<AppState>> for DocumentUpload {
    type Rejection = SyncServerError;

    async fn from_request(req: Request, state: &Arc<AppState>) -> Result<Self, Self::Rejection> {
        let headers = req.headers();
        let device = device_id(headers)?;

        if !headers.get(header::CONTENT_TYPE).is_some_and(|v| {
            v.as_bytes()
                .eq_ignore_ascii_case(b"application/octet-stream")
        }) {
            return Err(
                ErrorKind::UnsupportedMediaType.error(anyhow!("Expected application/octet-stream"))
            );
        }

        let permit = state
            .transfer_slots
            .clone()
            .acquire_owned()
            .await
            .map_err(anyhow::Error::from)?;

        let header = single_header(headers, &METADATA_HEADER)
            .ok()
            .flatten()
            .filter(|v| v.len() <= 16 * 1024)
            .ok_or_else(|| {
                ErrorKind::ClientError.error(anyhow!("Missing or invalid {METADATA_HEADER}"))
            })?;

        let bytes = STANDARD
            .decode(header.as_bytes())
            .map_err(|e| ErrorKind::ClientError.error(e))?;
        let Json(metadata) = Json::<PutDocument>::from_bytes(&bytes).map_err(map_json_rejection)?;
        let hash = single_header(headers, &HASH_HEADER)
            .map_err(|_| ErrorKind::ClientError.error(anyhow!("Multiple {HASH_HEADER} headers")))?;

        let content = if let Some(hash) = hash {
            let mut expected = [0; 32];
            hex::decode_to_slice(hash.as_bytes(), &mut expected)
                .map_err(|e| ErrorKind::ClientError.error(e))?;

            Some(
                StagedContent::receive(
                    state.database.staging_directory(),
                    req.into_body(),
                    state.config.max_body_bytes(),
                    expected,
                )
                .await?,
            )
        } else {
            to_bytes(req.into_body(), 0).await.map_err(|_| {
                ErrorKind::ClientError.error(anyhow!("File bodies require {HASH_HEADER}"))
            })?;

            None
        };

        Ok(Self {
            permit,
            metadata,
            content,
            device,
        })
    }
}

impl DocumentUpload {
    pub fn into_upload(
        self,
        document_id: DocumentId,
        user: UserId,
    ) -> Result<Upload, SyncServerError> {
        Upload::new(
            self.metadata,
            self.content,
            document_id,
            user,
            self.device,
            self.permit,
        )
    }
}

fn map_json_rejection(error: JsonRejection) -> SyncServerError {
    if error.status() == StatusCode::UNPROCESSABLE_ENTITY {
        ErrorKind::UnprocessableEntity.error(error)
    } else {
        ErrorKind::ClientError.error(error)
    }
}
