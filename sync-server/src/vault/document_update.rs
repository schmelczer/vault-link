mod content;
mod mutation;

#[cfg(test)]
mod tests;

use anyhow::anyhow;
use content::decode_snapshot;
use sha2::{Digest, Sha256};
use tokio::sync::OwnedSemaphorePermit;
use tracing::debug;

use crate::{
    errors::{ErrorKind, SyncServerError},
    presence::VaultHubs,
    protocol::http::{DocumentUpdateResponse, PutDocument},
    shutdown::ShutdownCoordinator,
    storage::{Database, document_byte_limit},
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
    pub max_body_bytes: usize,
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
enum Action<Content, Parent> {
    Write(Destination, Option<Parent>, Content),
    Rename(Destination, Parent),
    Delete(Parent),
}

// Validation resolves parent IDs against the current transaction. Decoding
// changes only the content, then the writer rechecks the original IDs.
#[derive(Debug)]
pub struct Upload<Content = String, Parent = VaultUpdateId> {
    action: Action<Content, Parent>,
    request: Request,
    permit: OwnedSemaphorePermit,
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

type Prepared = Upload<Vec<u8>>;

enum Precondition<C> {
    Reply(DocumentUpdateResponse),
    Ready(Upload<C, VaultDocument>),
}

impl Upload {
    pub fn parse(
        push: PutDocument,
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
            content,
        } = push;
        if parent.is_some_and(|id| id < 0) {
            return Err(
                ErrorKind::ClientError.error(anyhow!("parentVersionId must be nonnegative"))
            );
        }
        // The request ID indexes the receipt. A retry may use a newer checkpoint.
        // Stream just the operation into the hash without copying the base64 body.
        let mut digest = digest_io::IoWrapper(Sha256::new());
        serde_json::to_writer(&mut digest, &(document_id, parent, &path, &content))
            .map_err(anyhow::Error::from)?;
        let fingerprint = digest.0.finalize().into();

        let action = match (parent, path, content) {
            (None, None, _) => Err("Delete requires parentVersionId"),
            (_, None, Some(_)) => Err("Cannot provide content when deleting a document"),
            (None, Some(_), None) => Err("Creating a document requires content"),
            (parent, Some(path), Some(snapshot)) => {
                Ok(Action::Write(Destination::parse(path)?, parent, snapshot))
            }
            (Some(parent), Some(path), None) => {
                Ok(Action::Rename(Destination::parse(path)?, parent))
            }
            (Some(parent), None, None) => Ok(Action::Delete(parent)),
        }
        .map_err(|message| ErrorKind::ClientError.error(anyhow!(message)))?;
        Ok(Self {
            action,
            request: Request {
                document_id,
                request_id,
                fingerprint,
                base_state_tag,
                user_id,
                device_id,
            },
            permit,
        })
    }
}

impl Upload<String, VaultDocument> {
    async fn prepare(self, max_body_bytes: usize) -> Result<Prepared, SyncServerError> {
        let Self {
            request,
            action,
            permit,
        } = self;
        let (action, permit) = match action {
            Action::Rename(dest, parent) => (Action::Rename(dest, parent.version), permit),
            Action::Delete(parent) => (Action::Delete(parent.version), permit),
            Action::Write(dest, parent, encoded) => {
                let parent = parent.map(|doc| doc.version);
                let limit = document_byte_limit(
                    max_body_bytes,
                    request.user_id.as_ref(),
                    &request.device_id,
                )
                .map_err(|error| ErrorKind::ClientError.error(error))?;
                // Keep admission with the buffer even if the caller disconnects.
                let (content, permit) =
                    tokio::task::spawn_blocking(move || (decode_snapshot(encoded, limit), permit))
                        .await?;
                let bytes = content.map_err(|error| ErrorKind::ClientError.error(error))?;
                (Action::Write(dest, parent, bytes), permit)
            }
        };
        Ok(Upload {
            action,
            request,
            permit,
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
        let checked = match upload.check_preconditions(tx.queries()).await? {
            Precondition::Reply(reply) => return Ok(reply),
            Precondition::Ready(checked) => checked,
        };
        drop(tx);
        let prepared = checked.prepare(self.max_body_bytes).await?;
        debug!(
            "Prepared document update {} for commit",
            prepared.request.request_id
        );
        self.commit(vault, prepared).await
    }
}
