use std::{io, sync::Arc};

use anyhow::anyhow;
use axum::{
    body::{Body, Bytes},
    extract::{FromRequestParts, Query, State},
    http::{HeaderValue, header},
    response::{IntoResponse, Response},
};
use futures_util::stream;
use serde::Deserialize;
use tokio::time::Instant;
use tracing::debug;

use crate::{
    app_state::AppState,
    errors::{ErrorKind, SyncServerError},
    server::{auth::VaultContext, extractors::DocumentVersionParam},
};

#[derive(Debug, Deserialize, FromRequestParts)]
#[from_request(via(Query), rejection(SyncServerError))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContentQuery {
    base_state_tag: String,
}

#[axum::debug_handler]
pub async fn fetch_document_version_content(
    ctx: VaultContext,
    DocumentVersionParam {
        document_id,
        vault_update_id,
    }: DocumentVersionParam,
    query: ContentQuery,
    State(state): State<Arc<AppState>>,
) -> Result<Response, SyncServerError> {
    debug!(
        "Fetching document version `{vault_update_id}` for document `{document_id}` in vault `{}`",
        ctx.vault_id
    );

    if vault_update_id <= 0 {
        return Err(ErrorKind::ClientError.error(anyhow!("Version must be positive")));
    }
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

    // Validate and read in one SQLite snapshot. An older common ancestor
    // cannot identify a version created after it on either branch.
    if tx
        .queries()
        .resolve_state_tag(&query.base_state_tag, vault_update_id)
        .await?
        .is_none()
    {
        return Err(ErrorKind::HistoryReset.error(anyhow!(
            "Checkpoint does not cover this version. Refresh the vault snapshot."
        )));
    }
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
