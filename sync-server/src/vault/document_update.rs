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
    errors::SyncServerError,
    protocol::http::{DocumentUpdateResponse, PushContent, PutDocument},
    shutdown::ShutdownCoordinator,
    storage::{Database, ReadTransaction, document_byte_limit},
    vault::{
        document::VaultDocument,
        ids::{DeviceId, DocumentId, UserId, VaultId, VaultUpdateId},
        portable_path::validate_path,
    },
};

#[derive(Debug)]
pub struct DocumentWriter<'a, N> {
    pub database: &'a Database,
    pub shutdown: &'a ShutdownCoordinator,
    pub max_body_bytes: usize,
    pub notify_commit: N,
}

enum DocumentOperation<C> {
    WriteContent {
        parent_id: Option<VaultUpdateId>,
        path: String,
        content: C,
    },
    Rename {
        parent_id: VaultUpdateId,
        path: String,
    },
    Delete {
        parent_id: VaultUpdateId,
    },
}

impl DocumentOperation<PushContent> {
    fn parse(
        parent_id: Option<VaultUpdateId>,
        path: Option<String>,
        content: Option<PushContent>,
    ) -> Result<Self, SyncServerError> {
        if parent_id.is_some_and(|id| id < 0) {
            return Err(SyncServerError::ClientError(anyhow!(
                "parentVersionId must be nonnegative"
            )));
        }

        let operation = match (parent_id, path, content) {
            (None, None, _) => {
                return Err(SyncServerError::ClientError(anyhow!(
                    "Delete requires parentVersionId"
                )));
            }
            (_, None, Some(_)) => {
                return Err(SyncServerError::ClientError(anyhow!(
                    "Cannot provide content when deleting a document"
                )));
            }
            (None, Some(_), None) => {
                return Err(SyncServerError::ClientError(anyhow!(
                    "Creating a document requires content"
                )));
            }
            (None, Some(_), Some(PushContent::Diff(_))) => {
                return Err(SyncServerError::ClientError(anyhow!(
                    "Diff requires a parent"
                )));
            }
            (parent_id, Some(path), Some(content)) => {
                validate_path(&path).map_err(SyncServerError::ClientError)?;
                Self::WriteContent {
                    parent_id,
                    path,
                    content,
                }
            }
            (Some(parent_id), Some(path), None) => {
                validate_path(&path).map_err(SyncServerError::ClientError)?;
                Self::Rename { parent_id, path }
            }
            (Some(parent_id), None, None) => Self::Delete { parent_id },
        };

        Ok(operation)
    }
}

struct PreparedUpload {
    operation: DocumentOperation<Vec<u8>>,
    permit: OwnedSemaphorePermit,
}

struct DocumentMutation {
    document_id: DocumentId,
    request_id: uuid::Uuid,
    fingerprint: [u8; 32],
    base_state_tag: String,
    user_id: UserId,
    device_id: DeviceId,
}

enum Precondition<C> {
    Done(DocumentUpdateResponse),
    Ready(CheckedOperation<C>),
}

enum CheckedOperation<C> {
    WriteContent {
        current: Option<VaultDocument>,
        path: String,
        path_key: String,
        content: C,
    },
    Rename {
        current: VaultDocument,
        path: String,
        path_key: String,
    },
    Delete {
        parent_id: VaultUpdateId,
    },
}

impl<N> DocumentWriter<'_, N>
where
    N: FnOnce(&VaultId, VaultUpdateId) + Send + 'static,
{
    pub async fn apply_document_update(
        self,
        permit: OwnedSemaphorePermit,
        vault: VaultId,
        document_id: DocumentId,
        user_id: UserId,
        device_id: DeviceId,
        push: PutDocument,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        debug!("Updating document `{document_id}` in vault `{vault}`");
        let request_id = push.request_id;

        let (operation, mutation, permit) = tokio::task::spawn_blocking(move || {
            let fingerprint =
                request_fingerprint(document_id, &push).map_err(anyhow::Error::from)?;
            let operation =
                DocumentOperation::parse(push.parent_version_id, push.path, push.content)?;
            let mutation = DocumentMutation {
                document_id,
                request_id,
                fingerprint,
                base_state_tag: push.base_state_tag,
                user_id,
                device_id,
            };
            Ok::<_, SyncServerError>((operation, mutation, permit))
        })
        .await??;

        let mut tx = self.database.create_readonly_transaction(&vault).await?;
        let checked = match mutation.check_preconditions(&mut tx, operation).await? {
            Precondition::Done(response) => return Ok(response),
            Precondition::Ready(checked) => checked,
        };
        let prepared = mutation
            .prepare(checked, tx, permit, self.max_body_bytes)
            .await?;
        debug!("Prepared document update {request_id} for commit");
        self.commit(mutation, vault, prepared).await
    }
}

impl DocumentMutation {
    async fn prepare(
        &self,
        checked: CheckedOperation<PushContent>,
        mut tx: ReadTransaction,
        permit: OwnedSemaphorePermit,
        max_body_bytes: usize,
    ) -> Result<PreparedUpload, SyncServerError> {
        let (operation, permit) = match checked {
            CheckedOperation::WriteContent {
                current,
                path,
                content,
                ..
            } => {
                let parent_id = current.as_ref().map(|doc| doc.version);
                let input = match content {
                    PushContent::Snapshot(snapshot) => EncodedContent::Snapshot(snapshot),
                    PushContent::Diff(diff) => {
                        let base = current
                            .as_ref()
                            .ok_or_else(|| anyhow!("Diff requires a validated parent"))?;
                        let bytes = tx
                            .get_document_content(&self.document_id, base.content_version)
                            .await?
                            .ok_or_else(|| anyhow!("Validated parent version is missing"))?;
                        EncodedContent::Diff {
                            diff,
                            parent: bytes,
                        }
                    }
                };
                drop(tx);
                let limit =
                    document_byte_limit(max_body_bytes, self.user_id.as_ref(), &self.device_id)
                        .map_err(SyncServerError::ClientError)?;
                // A cancelled request keeps its slot until the worker drops its buffers.
                let (content, permit) = tokio::task::spawn_blocking(move || {
                    input.decode(limit).map(|content| (content, permit))
                })
                .await?
                .map_err(SyncServerError::ClientError)?;
                (
                    DocumentOperation::WriteContent {
                        parent_id,
                        path,
                        content,
                    },
                    permit,
                )
            }
            CheckedOperation::Rename { current, path, .. } => (
                DocumentOperation::Rename {
                    parent_id: current.version,
                    path,
                },
                permit,
            ),
            CheckedOperation::Delete { parent_id } => {
                (DocumentOperation::Delete { parent_id }, permit)
            }
        };
        Ok(PreparedUpload { operation, permit })
    }
}
