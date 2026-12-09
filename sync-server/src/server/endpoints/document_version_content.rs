use std::{io, sync::Arc};

use anyhow::anyhow;
use axum::{
    Extension,
    body::{Body, Bytes},
    extract::State,
    http::{HeaderValue, header},
    response::{IntoResponse, Response},
};
use futures_util::stream;
use tokio::time::Instant;
use tracing::debug;

use crate::{
    app_state::AppState,
    errors::{ErrorKind, SyncServerError},
    server::{
        auth::VaultContext,
        extractors::{DocumentVersionParam, ValidatedPath},
    },
};

#[axum::debug_handler]
pub async fn fetch_document_version_content(
    Extension(ctx): Extension<VaultContext>,
    ValidatedPath(DocumentVersionParam {
        document_id,
        vault_update_id,
    }): ValidatedPath<DocumentVersionParam>,
    State(state): State<Arc<AppState>>,
) -> Result<Response, SyncServerError> {
    debug!(
        "Fetching document version `{vault_update_id}` for document `{document_id}` in vault `{}`",
        ctx.vault_id
    );

    let deadline = Instant::now() + state.config.response_timeout;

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

    let content = tx
        .queries()
        .get_document_content(&document_id, vault_update_id)
        .await?
        .ok_or_else(|| {
            ErrorKind::NotFound.error(anyhow!(
                "Document `{document_id}` does not have version `{vault_update_id}`",
            ))
        })?;
    drop(tx);

    let content_len = content.len();
    let chunks = stream::unfold(
        (Bytes::from(content), permit),
        move |(mut bytes, permit)| async move {
            if bytes.is_empty() {
                return None;
            }
            let chunk = if Instant::now() >= deadline {
                bytes.clear();
                Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "Download response timed out",
                ))
            } else {
                Ok(bytes.split_to(bytes.len().min(64 * 1024)))
            };
            Some((chunk, (bytes, permit)))
        },
    );
    let body = Body::from_stream(chunks);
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
