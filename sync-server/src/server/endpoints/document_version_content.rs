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
    consts::CHUNK_SIZE,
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
        .transfer_slots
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

    let content_len = tx
        .queries()
        .content_size(&document_id, vault_update_id)
        .await?
        .ok_or_else(|| {
            ErrorKind::NotFound.error(anyhow!(
                "Document `{document_id}` does not have version `{vault_update_id}`",
            ))
        })?;

    let content_len = usize::try_from(content_len).map_err(anyhow::Error::from)?;

    let chunks = stream::try_unfold(
        (tx, permit, 0_i64, content_len),
        move |(mut tx, permit, index, remaining)| async move {
            if remaining == 0 {
                return Ok(None);
            }

            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "Download response timed out",
                ));
            }

            let chunk = tokio::time::timeout_at(
                deadline,
                tx.queries().content_chunk(vault_update_id, index),
            )
            .await
            .map_err(io::Error::other)?
            .map_err(io::Error::other)?;

            let len = remaining.min(CHUNK_SIZE);

            if chunk.len() != len {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Incomplete stored version",
                ));
            }

            Ok(Some((
                Bytes::from(chunk),
                (tx, permit, index + 1, remaining - len),
            )))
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
