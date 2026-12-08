use anyhow::anyhow;
use tracing::error;

use super::{DocumentMutation, Precondition, PreparedUpload};
use crate::{
    app_state::{
        AppState,
        database::{
            AllocatedEvent, Database, PathMutationError, Transaction, WriteTransaction,
            models::StoredDocumentVersion,
        },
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
        // A competing write or an identical retry may have committed during decoding.
        let mut tx = state.database.create_write_transaction(&vault).await?;
        let (current, path_key) = match self
            .check_preconditions(&mut tx, prepared.content.is_some())
            .await
        {
            Ok(Precondition::Done(reply)) => {
                tx.rollback().await?;
                return Ok(reply);
            }
            Ok(Precondition::Ready { current, path_key }) => (current, path_key),
            Err(error) => {
                let _ = tx.rollback().await;
                return Err(error);
            }
        };
        let (event_id, response) = match self.write(&mut tx, current, path_key, prepared).await {
            Ok(result) => result,
            Err(error) => {
                let _ = tx.rollback().await;
                return Err(error);
            }
        };
        commit_and_notify(tx, state, vault, event_id).await?;
        Ok(response)
    }

    pub(super) async fn check_preconditions(
        &self,
        tx: &mut Transaction<'_>,
        has_content: bool,
    ) -> Result<Precondition, SyncServerError> {
        if let Some(event) = find_replayed_request(tx, self.request_id, &self.fingerprint).await? {
            let Some(path) = self.path.as_deref() else {
                return Ok(Precondition::Done(DocumentUpdateResponse::Deleted {
                    document_id: self.document_id,
                    vault_update_id: event.event_id,
                    state_tag: event.state_tag,
                }));
            };

            if has_content {
                let meta = Database::get_document_metadata_by_version(tx, event.event_id)
                    .await?
                    .ok_or_else(|| {
                        SyncServerError::ServerError(anyhow!(
                            "Stored event does not match document content request"
                        ))
                    })?;

                return Ok(Precondition::Done(DocumentUpdateResponse::Accepted {
                    document: VaultDocument::from_version(path.to_owned(), event.event_id, meta),
                    state_tag: event.state_tag,
                }));
            }

            if let Some(current) = Database::get_current_document(tx, &self.document_id).await?
                && current.version == event.event_id
            {
                return Ok(Precondition::Done(DocumentUpdateResponse::Accepted {
                    document: current,
                    state_tag: event.state_tag,
                }));
            }

            let head_event_id = Database::get_latest_event_id(tx).await?;

            return Ok(Precondition::Done(DocumentUpdateResponse::Conflict {
                head_event_id,
            }));
        }

        let current = Database::get_current_document(tx, &self.document_id).await?;

        let cas_ok = match (&current, self.parent_id) {
            (Some(doc), Some(parent)) => doc.version == parent,
            (None, None) => !Database::has_document_history(tx, &self.document_id).await?,
            _ => false,
        };

        if !cas_ok {
            let head_event_id = Database::get_latest_event_id(tx).await?;
            return Ok(Precondition::Done(DocumentUpdateResponse::Conflict {
                head_event_id,
            }));
        }

        let path_key = if let Some(path) = self.path.as_deref() {
            match Database::check_path_available(tx, path, &self.document_id).await {
                Ok(key) => Some(key),
                Err(PathMutationError::Conflict) => {
                    let head_event_id = Database::get_latest_event_id(tx).await?;
                    return Ok(Precondition::Done(DocumentUpdateResponse::Conflict {
                        head_event_id,
                    }));
                }
                Err(PathMutationError::Database(error)) => {
                    return Err(SyncServerError::from(error));
                }
            }
        } else {
            None
        };

        Ok(Precondition::Ready { current, path_key })
    }

    async fn write(
        self,
        tx: &mut WriteTransaction,
        current: Option<VaultDocument>,
        path_key: Option<String>,
        prepared: PreparedUpload,
    ) -> Result<(VaultUpdateId, DocumentUpdateResponse), SyncServerError> {
        let event = tx
            .allocate_event(self.request_id, &self.fingerprint)
            .await?;
        let vault_update_id = event.event_id;
        let state_tag = event.state_tag;

        let response = match (self.path, prepared.content) {
            (Some(path), content) => {
                let path_key = path_key.ok_or_else(|| {
                    SyncServerError::ServerError(anyhow!("Missing path key for document write"))
                })?;
                let document = if let Some(content) = content {
                    let version = StoredDocumentVersion {
                        vault_update_id,
                        document_id: self.document_id,
                        content,
                        updated_date: time::OffsetDateTime::now_utc(),
                        user_id: self.user_id,
                        device_id: self.device_id,
                    };
                    tx.insert_document_version(&version).await?;
                    // Release the decoded buffer before waiting for durable commit.
                    VaultDocument::from_version(path, vault_update_id, version.into())
                } else {
                    let mut document = current.ok_or_else(|| {
                        SyncServerError::ServerError(anyhow!(
                            "Validated current document is missing"
                        ))
                    })?;
                    document.path = path;
                    document.version = vault_update_id;
                    document
                };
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
            (None, None) => {
                tx.delete_current_document(&self.document_id).await?;
                DocumentUpdateResponse::Deleted {
                    document_id: self.document_id,
                    vault_update_id,
                    state_tag,
                }
            }
            (None, Some(_)) => {
                return Err(SyncServerError::ServerError(anyhow!(
                    "Invalid validated state: delete with content"
                )));
            }
        };

        Ok((vault_update_id, response))
    }
}

async fn find_replayed_request(
    tx: &mut Transaction<'_>,
    request_id: uuid::Uuid,
    fingerprint: &[u8],
) -> Result<Option<AllocatedEvent>, SyncServerError> {
    let Some((event, stored_fingerprint)) =
        Database::find_event_by_request_id(tx, request_id).await?
    else {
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
    let task_guard = state.track_task();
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
