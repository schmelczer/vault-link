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
enum Action {
    Write(Destination),
    Rename(Destination),
    Delete,
}

#[derive(Debug)]
struct DocumentMutation {
    action: Action,
    parent: Option<VaultUpdateId>,
    document_id: DocumentId,
    request_id: uuid::Uuid,
    fingerprint: [u8; 32],
    base_state_tag: String,
    user_id: UserId,
    device_id: DeviceId,
}

#[derive(Debug)]
pub struct Upload<C> {
    mutation: DocumentMutation,
    content: Option<C>,
    permit: OwnedSemaphorePermit,
}

enum Precondition {
    Reply(DocumentUpdateResponse),
    Ready(Option<VaultDocument>),
}

impl Upload<PushContent> {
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
        let action = match (parent, path, &content) {
            (None, None, _) => Err("Delete requires parentVersionId"),
            (_, None, Some(_)) => Err("Cannot provide content when deleting a document"),
            (None, Some(_), None) => Err("Creating a document requires content"),
            (None, Some(_), Some(PushContent::Diff(_))) => Err("Diff requires a parent"),
            (_, Some(path), Some(_)) => Ok(Action::Write(Destination::parse(path)?)),
            (Some(_), Some(path), None) => Ok(Action::Rename(Destination::parse(path)?)),
            (Some(_), None, None) => Ok(Action::Delete),
        }
        .map_err(|message| ErrorKind::ClientError.error(anyhow!(message)))?;
        Ok(Self {
            mutation: DocumentMutation {
                action,
                parent,
                document_id,
                request_id,
                fingerprint,
                base_state_tag,
                user_id,
                device_id,
            },
            content,
            permit,
        })
    }

    async fn prepare(
        self,
        mut tx: ReadTransaction,
        current: Option<VaultDocument>,
        max_body_bytes: usize,
    ) -> Result<Upload<Vec<u8>>, SyncServerError> {
        let Self {
            mutation,
            content,
            permit,
        } = self;
        let input = match content {
            None => {
                return Ok(Upload {
                    mutation,
                    content: None,
                    permit,
                });
            }
            Some(PushContent::Snapshot(encoded)) => EncodedContent::Snapshot(encoded),
            Some(PushContent::Diff(diff)) => {
                let base = current.ok_or_else(|| anyhow!("Diff requires a validated parent"))?;
                let parent = tx
                    .queries()
                    .get_document_content(&mutation.document_id, base.content_version)
                    .await?
                    .ok_or_else(|| anyhow!("Validated parent version is missing"))?;
                EncodedContent::Diff { diff, parent }
            }
        };
        drop(tx);
        let limit = document_byte_limit(
            max_body_bytes,
            mutation.user_id.as_ref(),
            &mutation.device_id,
        )
        .map_err(|error| ErrorKind::ClientError.error(error))?;
        // The worker owns the permit through cancellation and hands it back with the decoded bytes.
        tokio::task::spawn_blocking(move || {
            let content = Some(
                input
                    .decode(limit)
                    .map_err(|error| ErrorKind::ClientError.error(error))?,
            );
            Ok(Upload {
                mutation,
                content,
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
        upload: Upload<PushContent>,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        let mut tx = self.database.create_readonly_transaction(&vault).await?;
        let current = match upload.mutation.check_preconditions(tx.queries()).await? {
            Precondition::Reply(reply) => return Ok(reply),
            Precondition::Ready(current) => current,
        };
        let prepared = upload.prepare(tx, current, self.max_body_bytes).await?;
        debug!(
            "Prepared document update {} for commit",
            prepared.mutation.request_id
        );
        self.commit(vault, prepared).await
    }
}
