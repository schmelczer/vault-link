use std::sync::Arc;

use axum::{Json, extract::State};

use crate::{
    app_state::AppState,
    errors::SyncServerError,
    protocol::http::DocumentUpdateResponse,
    server::{auth::VaultContext, extractors::DocumentParam},
    vault::update::{DocumentUpload, DocumentWriter},
};

mod multipart;

#[axum::debug_handler]
pub async fn put_document(
    ctx: VaultContext,
    DocumentParam { document_id }: DocumentParam,
    State(state): State<Arc<AppState>>,
    upload: DocumentUpload,
) -> Result<Json<DocumentUpdateResponse>, SyncServerError> {
    let upload = upload.validate(document_id, ctx.user_id)?;

    let writer = DocumentWriter {
        database: &state.database,
        shutdown: &state.shutdown,
        hubs: &state.vault_hubs,
        trash_retention_days: state.config.trash_retention_days,
    };
    let response = writer.apply(ctx.vault_id, upload).await?;

    Ok(Json(response))
}
