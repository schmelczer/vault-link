use anyhow::anyhow;
use tracing::error;

use super::{CheckedOperation, DocumentMutation, DocumentOperation, Precondition, PreparedUpload};
use crate::{
    app_state::{
        AppState,
        database::{AllocatedEvent, ReadTransaction, WriteTransaction},
    },
    errors::SyncServerError,
    protocol::http::{DocumentUpdateResponse, VaultDocument},
    vault::ids::{VaultId, VaultUpdateId},
};

impl DocumentMutation {
    pub(super) async fn commit(
        self,
        state: &AppState,
        vault: VaultId,
        prepared: PreparedUpload,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        let PreparedUpload {
            operation,
            admission,
        } = prepared;
        // A competing write or an identical retry may have committed during decoding.
        let mut tx = state.database.create_write_transaction(&vault).await?;
        let checked = match self.check_preconditions(&mut tx, operation).await {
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

        let (event_id, response) = match self.write(&mut tx, checked).await {
            Ok(result) => result,
            Err(error) => {
                let _ = tx.rollback().await;
                return Err(error);
            }
        };
        // Release upload admission after SQLite has buffered the row and before waiting on durable commit.
        drop(admission);
        commit_and_notify(tx, state, vault, event_id).await?;
        Ok(response)
    }

    pub(super) async fn check_preconditions<S, E>(
        &self,
        tx: &mut ReadTransaction,
        operation: DocumentOperation<S, E>,
    ) -> Result<Precondition<S, E>, SyncServerError> {
        if let Some(event) = find_replayed_request(tx, self.request_id, &self.fingerprint).await? {
            let reply = match &operation {
                DocumentOperation::Delete { .. } => DocumentUpdateResponse::Deleted {
                    document_id: self.document_id,
                    vault_update_id: event.event_id,
                    state_tag: event.state_tag,
                },
                DocumentOperation::Create { path, .. } | DocumentOperation::Edit { path, .. } => {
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
            return Ok(Precondition::Done(reply));
        }

        let current = tx.get_current_document(&self.document_id).await?;
        match operation {
            DocumentOperation::Create { path, content } => {
                if current.is_some() || tx.has_document_history(&self.document_id).await? {
                    return conflict(tx).await;
                }
                let Some(path_key) = tx.check_path_available(&path, &self.document_id).await?
                else {
                    return conflict(tx).await;
                };
                Ok(Precondition::Ready(CheckedOperation::Create {
                    path,
                    path_key,
                    content,
                }))
            }
            DocumentOperation::Edit {
                parent_id,
                path,
                content,
            } => {
                let Some(current) = current.filter(|doc| doc.version == parent_id) else {
                    return conflict(tx).await;
                };
                let Some(path_key) = tx.check_path_available(&path, &self.document_id).await?
                else {
                    return conflict(tx).await;
                };
                Ok(Precondition::Ready(CheckedOperation::Edit {
                    parent_id,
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

    async fn write(
        self,
        tx: &mut WriteTransaction,
        checked: CheckedOperation<Vec<u8>, Vec<u8>>,
    ) -> Result<(VaultUpdateId, DocumentUpdateResponse), SyncServerError> {
        let event = tx
            .allocate_event(self.request_id, &self.fingerprint)
            .await?;
        let vault_update_id = event.event_id;
        let state_tag = event.state_tag;

        let response = match checked {
            CheckedOperation::Create {
                path,
                path_key,
                content,
            }
            | CheckedOperation::Edit {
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
                tx.upsert_current_document(
                    &self.document_id,
                    &document.path,
                    &path_key,
                    document.version,
                    document.content_version,
                )
                .await?;
                DocumentUpdateResponse::Accepted {
                    document,
                    state_tag,
                }
            }
            CheckedOperation::Rename {
                mut current,
                path,
                path_key,
            } => {
                current.path = path;
                current.version = vault_update_id;
                tx.upsert_current_document(
                    &self.document_id,
                    &current.path,
                    &path_key,
                    current.version,
                    current.content_version,
                )
                .await?;
                DocumentUpdateResponse::Accepted {
                    document: current,
                    state_tag,
                }
            }
            CheckedOperation::Delete { .. } => {
                tx.delete_current_document(&self.document_id).await?;
                DocumentUpdateResponse::Deleted {
                    document_id: self.document_id,
                    vault_update_id,
                    state_tag,
                }
            }
        };

        Ok((vault_update_id, response))
    }
}

async fn conflict<S, E>(tx: &mut ReadTransaction) -> Result<Precondition<S, E>, SyncServerError> {
    let head_event_id = tx.get_latest_event_id().await?;
    Ok(Precondition::Done(DocumentUpdateResponse::Conflict {
        head_event_id,
    }))
}

async fn find_replayed_request(
    tx: &mut ReadTransaction,
    request_id: uuid::Uuid,
    fingerprint: &[u8],
) -> Result<Option<AllocatedEvent>, SyncServerError> {
    let Some((event, stored_fingerprint)) = tx.find_event_by_request_id(request_id).await? else {
        return Ok(None);
    };

    if stored_fingerprint != fingerprint {
        return Err(SyncServerError::ClientError(anyhow!(
            "Request ID was reused with a different payload"
        )));
    }

    Ok(Some(event))
}

/// Never advertise a write before its event and data are durably committed.
/// Run in a spawned task so an HTTP client disconnect mid-commit cannot drop
/// the post-commit wakeup notification.
async fn commit_and_notify(
    tx: WriteTransaction,
    state: &AppState,
    vault: VaultId,
    head_event_id: VaultUpdateId,
) -> Result<(), SyncServerError> {
    let vaults = state.vaults.clone();
    let task_guard = state.shutdown.track_task();
    tokio::spawn(async move {
        let _task_guard = task_guard;
        if let Err(err) = tx.commit().await {
            error!("Failed to commit transaction for vault `{vault}`: {err}");
            return Err(err);
        }
        vaults.notify_about_vault_update(&vault, head_event_id);
        Ok(())
    })
    .await??;

    Ok(())
}
