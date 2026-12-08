use std::sync::Arc;

use axum::{Extension, Json, extract::State};

use crate::{
    app_state::AppState,
    errors::SyncServerError,
    protocol::http::DocumentUpdateResponse,
    server::{
        auth::VaultContext,
        extractors::{DeviceIdHeader, DocumentParam, DocumentUpload, ValidatedPath},
    },
};

#[axum::debug_handler]
pub async fn put_document(
    Extension(ctx): Extension<VaultContext>,
    ValidatedPath(DocumentParam { document_id }): ValidatedPath<DocumentParam>,
    DeviceIdHeader(device_id): DeviceIdHeader,
    State(state): State<Arc<AppState>>,
    DocumentUpload { permit, body: push }: DocumentUpload,
) -> Result<Json<DocumentUpdateResponse>, SyncServerError> {
    let response = state
        .document_writer()
        .apply_document_update(
            permit,
            ctx.vault_id,
            document_id,
            ctx.user_id,
            device_id,
            push,
        )
        .await?;
    Ok(Json(response))
}
