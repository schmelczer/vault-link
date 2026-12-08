use std::{
    io,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use anyhow::anyhow;
use axum::{
    Extension,
    body::{Body, Bytes},
    extract::State,
    http::{HeaderValue, header},
    response::{IntoResponse, Response},
};
use futures_util::Stream;
use tokio::{sync::OwnedSemaphorePermit, time::Instant};
use tracing::debug;

use crate::{
    app_state::{AppState, database::Database},
    errors::SyncServerError,
    protocol::http::DocumentVersionParam,
    server::{auth::VaultContext, extractors::ValidatedPath},
    vault::ids::CanonicalUuid,
};

struct PermitBytesStream {
    bytes: Bytes,
    deadline: Instant,
    _permit: OwnedSemaphorePermit,
}

impl Stream for PermitBytesStream {
    type Item = Result<Bytes, io::Error>;

    fn poll_next(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        const CHUNK_SIZE: usize = 64 * 1024;
        if self.bytes.is_empty() {
            return Poll::Ready(None);
        }
        if Instant::now() >= self.deadline {
            self.bytes.clear();
            return Poll::Ready(Some(Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Download response timed out",
            ))));
        }
        let len = self.bytes.len().min(CHUNK_SIZE);
        Poll::Ready(Some(Ok(self.bytes.split_to(len))))
    }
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

    let deadline = Instant::now()
        .checked_add(state.config.server.response_timeout)
        .ok_or_else(|| SyncServerError::ServerError(anyhow!("Response deadline overflow")))?;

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
        deadline,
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
