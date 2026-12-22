use std::sync::Arc;

use anyhow::anyhow;
use axum::{
    Json,
    extract::{FromRequest, Request, rejection::JsonRejection},
    http::{StatusCode, header},
};
use futures_util::TryStreamExt as _;
use multer::{Constraints, Multipart, SizeLimit};

use super::{StagedContent, Upload};
use crate::{
    app_state::AppState,
    errors::{ErrorKind, SyncServerError},
    protocol::http::PutDocument,
    server::extractors::single_header,
    vault::ids::{DocumentId, UserId},
};

/// Hold admission from the first byte through the write transaction.
#[derive(Debug)]
pub struct DocumentUpload {
    permit: tokio::sync::OwnedSemaphorePermit,
    metadata: PutDocument,
    content: Option<StagedContent>,
}

impl FromRequest<Arc<AppState>> for DocumentUpload {
    type Rejection = SyncServerError;

    async fn from_request(req: Request, state: &Arc<AppState>) -> Result<Self, Self::Rejection> {
        let content_type = single_header(req.headers(), &header::CONTENT_TYPE)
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
        })
    }
}

impl DocumentUpload {
    pub(super) fn into_upload(
        self,
        document_id: DocumentId,
        user: UserId,
    ) -> Result<Upload, SyncServerError> {
        Upload::new(self.metadata, self.content, document_id, user, self.permit)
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
