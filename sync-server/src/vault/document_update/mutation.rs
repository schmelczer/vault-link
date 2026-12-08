use anyhow::anyhow;
use tracing::error;

use super::{
    CheckedOperation, DocumentMutation, DocumentOperation, DocumentWriter, Precondition,
    PreparedUpload,
};
use crate::{
    errors::SyncServerError,
    protocol::http::DocumentUpdateResponse,
    storage::{ReadTransaction, WriteTransaction},
    vault::document::VaultDocument,
    vault::ids::{VaultId, VaultUpdateId},
};

impl<N> DocumentWriter<'_, N>
where
    N: FnOnce(&VaultId, VaultUpdateId) + Send + 'static,
{
    pub(super) async fn commit(
        self,
        mutation: DocumentMutation,
        vault: VaultId,
        prepared: PreparedUpload,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        let PreparedUpload { operation, permit } = prepared;
        // A competing write or an identical retry may have committed during decoding.
        let mut tx = self.database.create_write_transaction(&vault).await?;
        let checked = match mutation.check_preconditions(&mut tx, operation).await {
            Ok(Precondition::Done(reply)) => {
                tx.rollback().await?;
                return Ok(reply);
            }
            Ok(Precondition::Ready(checked)) => checked,
            Err(error) => {
                let _ = tx.rollback().await;
                return Err(error);
            }
        };

        let (event_id, response) = match mutation.write(&mut tx, checked).await {
            Ok(result) => result,
            Err(error) => {
                let _ = tx.rollback().await;
                return Err(error);
            }
        };
        // Release upload admission after SQLite has buffered the row and before waiting on durable commit.
        drop(permit);
        self.commit_and_notify(tx, vault, event_id).await?;
        Ok(response)
    }

    /// Never advertise a write before its event and data are durably committed.
    /// Run in a spawned task so an HTTP client disconnect mid-commit cannot drop
    /// the post-commit wakeup notification.
    async fn commit_and_notify(
        self,
        tx: WriteTransaction,
        vault: VaultId,
        head_event_id: VaultUpdateId,
    ) -> Result<(), SyncServerError> {
        let task_guard = self.shutdown.track_task();
        let notify_commit = self.notify_commit;
        tokio::spawn(async move {
            let _task_guard = task_guard;
            if let Err(err) = tx.commit().await {
                error!("Failed to commit transaction for vault `{vault}`: {err}");
                return Err(err);
            }
            notify_commit(&vault, head_event_id);
            Ok(())
        })
        .await??;

        Ok(())
    }
}

impl DocumentMutation {
    pub(super) async fn check_preconditions<C>(
        &self,
        tx: &mut ReadTransaction,
        operation: DocumentOperation<C>,
    ) -> Result<Precondition<C>, SyncServerError> {
        let parent = match &operation {
            DocumentOperation::WriteContent { parent_id, .. } => *parent_id,
            DocumentOperation::Rename { parent_id, .. }
            | DocumentOperation::Delete { parent_id } => Some(*parent_id),
        };
        // A checkpoint at or after the parent proves which incarnation of that
        // numeric revision the client saw. Later unrelated commits remain valid.
        if !tx
            .contains_state_tag(&self.base_state_tag, parent.unwrap_or(0))
            .await?
        {
            return conflict(tx).await;
        }

        if let Some(response) = self.replay_response(tx, &operation).await? {
            return Ok(Precondition::Done(response));
        }

        let current = tx.get_current_document(&self.document_id).await?;
        match operation {
            DocumentOperation::WriteContent {
                parent_id,
                path,
                content,
            } => {
                if current.as_ref().map(|doc| doc.version) != parent_id
                    || (parent_id.is_none() && tx.has_document_history(&self.document_id).await?)
                {
                    return conflict(tx).await;
                }
                let Some(path_key) = tx.check_path_available(&path, &self.document_id).await?
                else {
                    return conflict(tx).await;
                };
                Ok(Precondition::Ready(CheckedOperation::WriteContent {
                    current,
                    path,
                    path_key,
                    content,
                }))
            }
            DocumentOperation::Rename { parent_id, path } => {
                let Some(current) = current.filter(|doc| doc.version == parent_id) else {
                    return conflict(tx).await;
                };
                let Some(path_key) = tx.check_path_available(&path, &self.document_id).await?
                else {
                    return conflict(tx).await;
                };
                Ok(Precondition::Ready(CheckedOperation::Rename {
                    current,
                    path,
                    path_key,
                }))
            }
            DocumentOperation::Delete { parent_id } => {
                if current.is_none_or(|doc| doc.version != parent_id) {
                    return conflict(tx).await;
                }
                Ok(Precondition::Ready(CheckedOperation::Delete { parent_id }))
            }
        }
    }

    async fn replay_response<C>(
        &self,
        tx: &mut ReadTransaction,
        operation: &DocumentOperation<C>,
    ) -> Result<Option<DocumentUpdateResponse>, SyncServerError> {
        let Some((event, fingerprint)) = tx.find_event_by_request_id(self.request_id).await? else {
            return Ok(None);
        };
        if fingerprint != self.fingerprint {
            return Err(SyncServerError::ClientError(anyhow!(
                "Request ID was reused with a different payload"
            )));
        }
        let reply = match operation {
            DocumentOperation::Delete { .. } => DocumentUpdateResponse::Deleted {
                document_id: self.document_id,
                vault_update_id: event.event_id,
                state_tag: event.state_tag,
            },
            DocumentOperation::WriteContent { path, .. } => {
                let meta = tx
                    .get_document_metadata_by_version(event.event_id)
                    .await?
                    .ok_or_else(|| {
                        SyncServerError::ServerError(anyhow!(
                            "Stored event does not match document content request"
                        ))
                    })?;
                DocumentUpdateResponse::Accepted {
                    document: VaultDocument::from_version(path.clone(), event.event_id, meta),
                    state_tag: event.state_tag,
                }
            }
            DocumentOperation::Rename { .. } => {
                if let Some(current) = tx.get_current_document(&self.document_id).await?
                    && current.version == event.event_id
                {
                    DocumentUpdateResponse::Accepted {
                        document: current,
                        state_tag: event.state_tag,
                    }
                } else {
                    DocumentUpdateResponse::Conflict {
                        head_event_id: tx.get_latest_event_id().await?,
                    }
                }
            }
        };
        Ok(Some(reply))
    }

    async fn write(
        self,
        tx: &mut WriteTransaction,
        checked: CheckedOperation<Vec<u8>>,
    ) -> Result<(VaultUpdateId, DocumentUpdateResponse), SyncServerError> {
        let event = tx
            .allocate_event(self.request_id, &self.fingerprint)
            .await?;
        let vault_update_id = event.event_id;
        let state_tag = event.state_tag;

        let (document, path_key) = match checked {
            CheckedOperation::WriteContent {
                path,
                path_key,
                content,
                ..
            } => {
                let document = VaultDocument {
                    document_id: self.document_id,
                    path,
                    version: vault_update_id,
                    content_version: vault_update_id,
                    updated_date: time::OffsetDateTime::now_utc(),
                    user_id: self.user_id,
                    device_id: self.device_id,
                    content_size: content.len(),
                };
                tx.insert_document_version(&document, &content).await?;
                // Release the decoded buffer before waiting for durable commit.
                drop(content);
                (document, path_key)
            }
            CheckedOperation::Rename {
                mut current,
                path,
                path_key,
            } => {
                current.path = path;
                current.version = vault_update_id;
                (current, path_key)
            }
            CheckedOperation::Delete { .. } => {
                tx.delete_current_document(&self.document_id).await?;
                return Ok((
                    vault_update_id,
                    DocumentUpdateResponse::Deleted {
                        document_id: self.document_id,
                        vault_update_id,
                        state_tag,
                    },
                ));
            }
        };

        tx.upsert_current_document(&document, &path_key).await?;
        Ok((
            vault_update_id,
            DocumentUpdateResponse::Accepted {
                document,
                state_tag,
            },
        ))
    }
}

async fn conflict<C>(tx: &mut ReadTransaction) -> Result<Precondition<C>, SyncServerError> {
    let head_event_id = tx.get_latest_event_id().await?;
    Ok(Precondition::Done(DocumentUpdateResponse::Conflict {
        head_event_id,
    }))
}
