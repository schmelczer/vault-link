mod content;
mod fingerprint;
mod mutation;

#[cfg(test)]
mod tests;

use anyhow::anyhow;
use content::EncodedContent;
use fingerprint::request_fingerprint;
use tokio::sync::OwnedSemaphorePermit;
use tracing::debug;

use crate::{
    errors::{ErrorKind, SyncServerError},
    presence::VaultHubs,
    protocol::http::{DocumentUpdateResponse, PushContent, PutDocument},
    shutdown::ShutdownCoordinator,
    storage::{Database, ReadTransaction, document_byte_limit},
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
enum Action<Snapshot, Edit, Parent> {
    Create(Destination, Snapshot),
    Edit(Destination, Parent, Edit),
    Rename(Destination, Parent),
    Delete(Parent),
}

// The wire format permits combinations (like a parentless diff) that don't
// make sense internally. Parse once, then only carry a valid action.
#[derive(Debug)]
pub struct Upload<Snapshot = String, Edit = PushContent, Parent = VaultUpdateId> {
    action: Action<Snapshot, Edit, Parent>,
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

type Prepared = Upload<Vec<u8>, Vec<u8>>;

enum Precondition<S, E> {
    Reply(DocumentUpdateResponse),
    Ready(Upload<S, E, VaultDocument>),
}

impl Upload {
    pub fn parse(
        push: PutDocument,
        document_id: DocumentId,
        user_id: UserId,
        device_id: DeviceId,
        permit: OwnedSemaphorePermit,
    ) -> Result<Self, SyncServerError> {
        let fingerprint = request_fingerprint(document_id, &push).map_err(anyhow::Error::from)?;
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
        let action = match (parent, path, content) {
            (None, None, _) => Err("Delete requires parentVersionId"),
            (_, None, Some(_)) => Err("Cannot provide content when deleting a document"),
            (None, Some(_), None) => Err("Creating a document requires content"),
            (None, Some(_), Some(PushContent::Diff(_))) => Err("Diff requires a parent"),
            (None, Some(path), Some(PushContent::Snapshot(snapshot))) => {
                Ok(Action::Create(Destination::parse(path)?, snapshot))
            }
            (Some(parent), Some(path), Some(content)) => {
                Ok(Action::Edit(Destination::parse(path)?, parent, content))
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

impl Upload<String, PushContent, VaultDocument> {
    async fn prepare(
        self,
        mut tx: ReadTransaction,
        max_body_bytes: usize,
    ) -> Result<Prepared, SyncServerError> {
        let Self {
            request,
            action,
            permit,
        } = self;
        let (destination, parent, input) = match action {
            Action::Rename(destination, parent) => {
                return Ok(Upload {
                    action: Action::Rename(destination, parent.version),
                    request,
                    permit,
                });
            }
            Action::Delete(parent) => {
                return Ok(Upload {
                    action: Action::Delete(parent.version),
                    request,
                    permit,
                });
            }
            Action::Create(destination, snapshot) => {
                (destination, None, EncodedContent::Snapshot(snapshot))
            }
            Action::Edit(destination, parent, content) => {
                let input = match content {
                    PushContent::Snapshot(encoded) => EncodedContent::Snapshot(encoded),
                    PushContent::Diff(diff) => {
                        let bytes = tx
                            .queries()
                            .get_document_content(&request.document_id, parent.content_version)
                            .await?
                            .ok_or_else(|| anyhow!("Validated parent version is missing"))?;
                        EncodedContent::Diff {
                            diff,
                            parent: bytes,
                        }
                    }
                };
                (destination, Some(parent.version), input)
            }
        };
        drop(tx);
        let limit =
            document_byte_limit(max_body_bytes, request.user_id.as_ref(), &request.device_id)
                .map_err(|error| ErrorKind::ClientError.error(error))?;
        // The worker owns the permit through cancellation and returns it with the bytes.
        tokio::task::spawn_blocking(move || {
            let content = input
                .decode(limit)
                .map_err(|error| ErrorKind::ClientError.error(error))?;
            let action = match parent {
                None => Action::Create(destination, content),
                Some(parent) => Action::Edit(destination, parent, content),
            };
            Ok(Upload {
                action,
                request,
                permit,
            })
        })
        .await?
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
        let prepared = checked.prepare(tx, self.max_body_bytes).await?;
        debug!(
            "Prepared document update {} for commit",
            prepared.request.request_id
        );
        self.commit(vault, prepared).await
    }
}
