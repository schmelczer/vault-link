use std::{
    convert::Infallible,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use anyhow::anyhow;
use axum::{
    Extension, Json,
    body::{Body, Bytes},
    extract::{Query, State, rejection::QueryRejection},
    http::{HeaderValue, header},
    response::{IntoResponse, Response},
};
use futures_util::Stream;
use serde::Deserialize;
use tokio::sync::OwnedSemaphorePermit;
use tracing::debug;

use crate::{
    app_state::{AppState, database::Database},
    consts::{DEFAULT_HISTORY_PAGE_SIZE, MAX_HISTORY_PAGE_SIZE},
    document_update::DocumentUpload,
    errors::SyncServerError,
    ids::{CanonicalUuid, VaultUpdateId},
    protocol::documents::{DocumentUpdateResponse, DocumentVersionWithoutContent, PutDocument},
    server::{
        auth::{DeviceIdHeader, VaultContext},
        extractors::{ValidatedJson, ValidatedPath},
    },
};

#[derive(Deserialize)]
pub(crate) struct DocumentParam {
    pub document_id: CanonicalUuid,
}

#[derive(Deserialize)]
pub struct DocumentVersionParam {
    pub document_id: CanonicalUuid,
    pub vault_update_id: VaultUpdateId,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HistoryQuery {
    before: Option<VaultUpdateId>,
    page_size: Option<usize>,
}

struct PermitBytesStream {
    bytes: Bytes,
    _permit: OwnedSemaphorePermit,
}

impl Stream for PermitBytesStream {
    type Item = Result<Bytes, Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        const CHUNK_SIZE: usize = 64 * 1024;
        if self.bytes.is_empty() {
            return Poll::Ready(None);
        }
        let len = self.bytes.len().min(CHUNK_SIZE);
        Poll::Ready(Some(Ok(self.bytes.split_to(len))))
    }
}

#[axum::debug_handler]
pub async fn put_document(
    Extension(ctx): Extension<VaultContext>,
    ValidatedPath(DocumentParam {
        document_id: CanonicalUuid(document_id),
    }): ValidatedPath<DocumentParam>,
    DeviceIdHeader(device_id): DeviceIdHeader,
    State(state): State<Arc<AppState>>,
    upload: DocumentUpload,
    ValidatedJson(push): ValidatedJson<PutDocument>,
) -> Result<Json<DocumentUpdateResponse>, SyncServerError> {
    let response = upload
        .apply(
            &state,
            ctx.vault_id,
            document_id,
            ctx.user_id,
            device_id,
            push,
        )
        .await?;
    Ok(Json(response))
}

#[axum::debug_handler]
pub async fn document_history(
    Extension(ctx): Extension<VaultContext>,
    ValidatedPath(DocumentParam {
        document_id: CanonicalUuid(document_id),
    }): ValidatedPath<DocumentParam>,
    query: Result<Query<HistoryQuery>, QueryRejection>,
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<DocumentVersionWithoutContent>>, SyncServerError> {
    let Query(query) = query.map_err(|error| SyncServerError::ClientError(error.into()))?;
    if query.before.is_some_and(|id| id < 0) {
        return Err(SyncServerError::ClientError(anyhow!(
            "before must be nonnegative"
        )));
    }

    let page_size = query.page_size.unwrap_or(DEFAULT_HISTORY_PAGE_SIZE);
    if !(1..=MAX_HISTORY_PAGE_SIZE).contains(&page_size) {
        return Err(SyncServerError::ClientError(anyhow!(
            "page_size must be between 1 and {MAX_HISTORY_PAGE_SIZE}"
        )));
    }

    debug!(
        "Fetching history for document `{document_id}` in vault `{}`",
        ctx.vault_id
    );

    let mut tx = state
        .database
        .create_readonly_transaction(&ctx.vault_id)
        .await?;
    let versions =
        Database::get_document_history(&mut tx, &document_id, query.before, page_size).await?;

    if versions.is_empty()
        && (query.before.is_none()
            || !Database::has_document_history(&mut tx, &document_id).await?)
    {
        return Err(SyncServerError::NotFound(anyhow!(
            "Document with id `{document_id}` not found"
        )));
    }

    Ok(Json(versions))
}

#[axum::debug_handler]
pub async fn fetch_document_version_content(
    Extension(ctx): Extension<VaultContext>,
    ValidatedPath(DocumentVersionParam {
        document_id: CanonicalUuid(document_id),
        vault_update_id,
    }): ValidatedPath<DocumentVersionParam>,
    State(state): State<Arc<AppState>>,
) -> Result<Response, SyncServerError> {
    debug!(
        "Fetching document version `{vault_update_id}` for document `{document_id}` in vault `{}`",
        ctx.vault_id
    );

    let permit = state
        .download_slots
        .clone()
        .acquire_owned()
        .await
        .map_err(anyhow::Error::from)?;
    let mut tx = state
        .database
        .create_readonly_transaction(&ctx.vault_id)
        .await?;

    let content = Database::get_document_content(&mut tx, &document_id, vault_update_id)
        .await?
        .ok_or_else(|| {
            SyncServerError::NotFound(anyhow!(
                "Document `{document_id}` does not have version `{vault_update_id}`",
            ))
        })?;
    drop(tx);

    let content_len = content.len();
    let body = Body::from_stream(PermitBytesStream {
        bytes: Bytes::from(content),
        _permit: permit,
    });
    Ok((
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            ),
            (header::CONTENT_LENGTH, HeaderValue::from(content_len)),
        ],
        body,
    )
        .into_response())
}
