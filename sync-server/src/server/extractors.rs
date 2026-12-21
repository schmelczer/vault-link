use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    Json,
    extract::{
        FromRequest, FromRequestParts, Path, Request,
        rejection::{JsonRejection, PathRejection, QueryRejection},
    },
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header, request::Parts},
};
use futures_util::TryStreamExt as _;
use multer::{Constraints, Multipart, SizeLimit};
use serde::Deserialize;

use crate::{
    app_state::AppState,
    consts::DEVICE_ID_HEADER_NAME,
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

        let content_type = single_header(headers, &header::CONTENT_TYPE)
            .map_err(|_| ErrorKind::ClientError.error(anyhow!("Multiple Content-Type headers")))?
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        let boundary = multer::parse_boundary(content_type).map_err(|error| match error {
            multer::Error::NoBoundary => ErrorKind::ClientError.error(error),
            _ => ErrorKind::UnsupportedMediaType.error(anyhow!("Expected multipart/form-data")),
        })?;

        if boundary.is_empty() || boundary.len() > 70 {
            return Err(ErrorKind::ClientError.error(anyhow!("Invalid multipart boundary")));
        }

        let permit = state
            .transfer_slots
            .clone()
            .acquire_owned()
            .await
            .map_err(anyhow::Error::from)?;

        let (metadata, content) = read_form(req, boundary, state).await?;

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

async fn read_form(
    req: Request,
    boundary: String,
    state: &AppState,
) -> Result<(PutDocument, Option<StagedContent>), SyncServerError> {
    let limit = state.config.max_body_bytes();

    // Leave room for metadata and multipart framing even at the file size limit.
    let limits = SizeLimit::new()
        .whole_stream((limit as u64).saturating_add(64 * 1024))
        .for_field("metadata", 16 * 1024)
        .for_field("sha256", 64);
    let mut form = Multipart::with_constraints(
        req.into_body().into_data_stream(),
        boundary,
        Constraints::new().size_limit(limits),
    );

    let mut metadata = None;
    let mut expected = None;
    let mut content = None;

    while let Some(field) = form.next_field().await.map_err(form_error)? {
        match field.name() {
            Some("metadata") if metadata.is_none() => {
                let bytes = field.bytes().await.map_err(form_error)?;
                let Json(value) =
                    Json::<PutDocument>::from_bytes(&bytes).map_err(map_json_rejection)?;

                metadata = Some(value);
            }
            Some("sha256") if expected.is_none() => {
                let bytes = field.bytes().await.map_err(form_error)?;
                let mut hash = [0; 32];
                hex::decode_to_slice(bytes, &mut hash)
                    .map_err(|e| ErrorKind::ClientError.error(e))?;

                expected = Some(hash);
            }
            Some("file") if content.is_none() => {
                content = Some(
                    StagedContent::receive(
                        state.database.staging_directory(),
                        field.map_err(form_error),
                        limit,
                    )
                    .await?,
                );
            }
            _ => {
                return Err(
                    ErrorKind::ClientError.error(anyhow!("Unknown or duplicate multipart field"))
                );
            }
        }
    }

    let metadata =
        metadata.ok_or_else(|| ErrorKind::ClientError.error(anyhow!("Missing metadata")))?;

    if content.as_ref().map(StagedContent::hash) != expected {
        return Err(ErrorKind::ClientError
            .error(anyhow!("File and SHA-256 must both be present and match")));
    }

    Ok((metadata, content))
}

fn form_error(error: multer::Error) -> SyncServerError {
    match error {
        multer::Error::FieldSizeExceeded { .. } | multer::Error::StreamSizeExceeded { .. } => {
            ErrorKind::PayloadTooLarge.error(error)
        }
        _ => ErrorKind::ClientError.error(error),
    }
}

fn map_json_rejection(error: JsonRejection) -> SyncServerError {
    if error.status() == StatusCode::UNPROCESSABLE_ENTITY {
        ErrorKind::UnprocessableEntity.error(error)
    } else {
        ErrorKind::ClientError.error(error)
    }
}
