use std::sync::Arc;

use axum::{Extension, Json, extract::State};

use crate::{
    app_state::AppState,
    errors::SyncServerError,
    protocol::http::{DocumentParam, DocumentUpdateResponse, PutDocument},
    server::{
        auth::{DeviceIdHeader, VaultContext},
        extractors::{ValidatedJson, ValidatedPath},
    },
    vault::{document_update::DocumentUpload, ids::CanonicalUuid},
};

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
