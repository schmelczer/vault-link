mod content;
mod multipart;
mod mutation;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use anyhow::anyhow;
use axum::{Json, extract::State};
use sha2::{Digest, Sha256};
use tokio::sync::OwnedSemaphorePermit;

use self::{content::StagedContent, multipart::DocumentUpload};
use crate::{
    app_state::AppState,
    errors::{ErrorKind, SyncServerError},
    presence::VaultHubs,
    protocol::http::{DocumentUpdateResponse, PutDocument},
    server::{auth::VaultContext, extractors::DocumentParam},
    shutdown::ShutdownCoordinator,
    storage::Database,
    utils::portable_path::{path_sort_key, validate_path},
    vault::ids::{DeviceId, DocumentId, UserId, VaultUpdateId},
};

#[axum::debug_handler]
pub async fn put_document(
    ctx: VaultContext,
    DocumentParam { document_id }: DocumentParam,
    State(state): State<Arc<AppState>>,
    upload: DocumentUpload,
) -> Result<Json<DocumentUpdateResponse>, SyncServerError> {
    let upload = upload.into_upload(document_id, ctx.user_id)?;

    let writer = DocumentWriter {
        database: &state.database,
        shutdown: &state.shutdown,
        hubs: &state.vault_hubs,
    };
    let response = writer.apply_document_update(ctx.vault_id, upload).await?;

    Ok(Json(response))
}

#[derive(Debug)]
struct DocumentWriter<'a> {
    database: &'a Database,
    shutdown: &'a ShutdownCoordinator,
    hubs: &'a VaultHubs,
}

#[derive(Debug)]
struct Destination {
    path: String,
    key: String,
}

impl Destination {
    fn parse(path: String) -> Result<Self, SyncServerError> {
        validate_path(&path).map_err(|error| ErrorKind::ClientError.error(error))?;

        Ok(Self {
            key: path_sort_key(&path),
            path,
        })
    }
}

#[derive(Debug)]
enum Action {
    Write(Destination, StagedContent),
    Rename(Destination),
    Delete,
}

#[derive(Debug)]
struct Upload {
    action: Action,
    parent: Option<VaultUpdateId>,
    request: Request,
    _permit: OwnedSemaphorePermit,
}

#[derive(Debug)]
struct Request {
    document_id: DocumentId,
    request_id: uuid::Uuid,
    fingerprint: [u8; 32],
    base_state_tag: String,
    user_id: UserId,
    device_id: DeviceId,
}

impl Upload {
    fn new(
        push: PutDocument,
        content: Option<StagedContent>,
        document_id: DocumentId,
        user_id: UserId,
        permit: OwnedSemaphorePermit,
    ) -> Result<Self, SyncServerError> {
        let PutDocument {
            request_id,
            device_id,
            base_state_tag,
            parent_version_id: parent,
            path,
        } = push;

        if device_id.trim().is_empty() {
            return Err(ErrorKind::ClientError.error(anyhow!("deviceId must not be empty")));
        }

        if parent.is_some_and(|id| id < 0) {
            return Err(
                ErrorKind::ClientError.error(anyhow!("parentVersionId must be non-negative"))
            );
        }

        // The request ID indexes the receipt. A retry may have a newer checkpoint.
        let hash = content.as_ref().map(StagedContent::hash);
        let operation =
            serde_json::to_vec(&(document_id, parent, &path, hash)).map_err(anyhow::Error::from)?;

        let action = match (parent, path, content) {
            (None, None, _) => Err("Delete requires parentVersionId"),
            (_, None, Some(_)) => Err("Cannot provide content when deleting a document"),
            (None, Some(_), None) => Err("Creating a document requires content"),
            (_, Some(path), Some(file)) => Ok(Action::Write(Destination::parse(path)?, file)),
            (Some(_), Some(path), None) => Ok(Action::Rename(Destination::parse(path)?)),
            (Some(_), None, None) => Ok(Action::Delete),
        }
        .map_err(|message| ErrorKind::ClientError.error(anyhow!(message)))?;

        Ok(Self {
            action,
            parent,
            request: Request {
                document_id,
                request_id,
                fingerprint: Sha256::digest(operation).into(),
                base_state_tag,
                user_id,
                device_id,
            },
            _permit: permit,
        })
    }
}
