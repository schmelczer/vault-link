mod content;
mod mutation;

#[cfg(test)]
mod tests;

use anyhow::anyhow;
pub use content::StagedContent;
use sha2::{Digest, Sha256};
use tokio::sync::OwnedSemaphorePermit;
use tracing::debug;

use crate::{
    errors::{ErrorKind, SyncServerError},
    presence::VaultHubs,
    protocol::http::{DocumentUpdateResponse, PutDocument},
    shutdown::ShutdownCoordinator,
    storage::Database,
    vault::{
        document::VaultDocument,
        ids::{DeviceId, DocumentId, UserId, VaultId, VaultUpdateId},
        portable_path::{path_sort_key, validate_path},
    },
};

#[derive(Debug)]
pub struct DocumentWriter<'a> {
    pub database: &'a Database,
    pub shutdown: &'a ShutdownCoordinator,
    pub hubs: &'a VaultHubs,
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
pub struct Upload {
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

enum Precondition {
    Reply(DocumentUpdateResponse),
    Ready(Option<VaultDocument>),
}

impl Upload {
    pub fn new(
        push: PutDocument,
        content: Option<StagedContent>,
        document_id: DocumentId,
        user_id: UserId,
        device_id: DeviceId,
        permit: OwnedSemaphorePermit,
    ) -> Result<Self, SyncServerError> {
        let PutDocument {
            request_id,
            base_state_tag,
            parent_version_id: parent,
            path,
        } = push;

        if parent.is_some_and(|id| id < 0) {
            return Err(
                ErrorKind::ClientError.error(anyhow!("parentVersionId must be nonnegative"))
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

impl DocumentWriter<'_> {
    pub async fn apply_document_update(
        self,
        vault: VaultId,
        upload: Upload,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        let mut tx = self.database.create_readonly_transaction(&vault).await?;

        // A retry or conflict can complete without waiting for a busy writer.
        if let Precondition::Reply(reply) = upload.check_preconditions(tx.queries()).await? {
            return Ok(reply);
        }

        drop(tx);
        debug!(
            "Prepared document update {} for commit",
            upload.request.request_id
        );

        self.commit(vault, upload).await
    }
}
