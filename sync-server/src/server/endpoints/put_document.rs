use std::sync::Arc;

use axum::{Json, extract::State};

use crate::{
    app_state::AppState,
    errors::SyncServerError,
    protocol::http::DocumentUpdateResponse,
    server::{
        auth::VaultContext,
        extractors::{DocumentParam, DocumentUpload},
    },
};

#[axum::debug_handler]
pub async fn put_document(
    ctx: VaultContext,
    DocumentParam { document_id }: DocumentParam,
    State(state): State<Arc<AppState>>,
    upload: DocumentUpload,
) -> Result<Json<DocumentUpdateResponse>, SyncServerError> {
    let upload = upload.into_upload(document_id, ctx.user_id)?;

    let response = state
        .document_writer()
        .apply_document_update(ctx.vault_id, upload)
        .await?;

    Ok(Json(response))
}
