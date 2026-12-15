use anyhow::anyhow;
use tracing::error;

use super::{Action, DocumentWriter, Precondition, Prepared, Upload};
use crate::{
    errors::{ErrorKind, SyncServerError},
    protocol::http::DocumentUpdateResponse,
    storage::{VaultRead, WriteTransaction},
    vault::document::VaultDocument,
    vault::ids::{VaultId, VaultUpdateId},
};

enum WriteOutcome {
    Commit {
        head: VaultUpdateId,
        reply: DocumentUpdateResponse,
    },
    Unchanged(DocumentUpdateResponse),
}

impl DocumentWriter<'_> {
    pub(super) async fn commit(
        self,
        vault: VaultId,
        prepared: Prepared,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        let mut tx = self.database.create_write_transaction(&vault).await?;
        match prepared.write_if_current(&mut tx).await {
            Ok(WriteOutcome::Commit { head, reply }) => {
                self.commit_and_notify(tx, vault, head).await?;
                Ok(reply)
            }
            Ok(WriteOutcome::Unchanged(reply)) => {
                tx.rollback().await?;
                Ok(reply)
            }
            Err(error) => {
                if let Err(rollback) = tx.rollback().await {
                    error!("Failed to roll back transaction for vault `{vault}`: {rollback}");
                }
                Err(error)
            }
        }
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
        let task_guard = self.shutdown.subscribe();
        let hubs = self.hubs.clone();
        tokio::spawn(async move {
            let _task_guard = task_guard;
            if let Err(err) = tx.commit().await {
                error!("Failed to commit transaction for vault `{vault}`: {err}");
                return Err(err);
            }
            hubs.notify_about_vault_update(&vault, head_event_id);
            Ok(())
        })
        .await??;

        Ok(())
    }
}

impl<S, E> Upload<S, E> {
    // Resolve parents in this transaction. Repeat after decoding because
    // another upload may have committed while we were preparing the bytes.
    pub(super) async fn check_preconditions(
        self,
        mut tx: VaultRead<'_>,
    ) -> Result<Precondition<S, E>, SyncServerError> {
        let parent_id = match &self.action {
            Action::Create(..) => 0,
            Action::Edit(_, parent, _) | Action::Rename(_, parent) | Action::Delete(parent) => {
                *parent
            }
        };
        if !tx
            .contains_state_tag(&self.request.base_state_tag, parent_id)
            .await?
        {
            return conflict(&mut tx).await;
        }
        if let Some(reply) = self.replay_response(&mut tx).await? {
            return Ok(Precondition::Reply(reply));
        }
        let Self {
            request,
            action,
            permit,
        } = self;
        let current = tx.get_current_document(&request.document_id).await?;
        let action = match (action, current) {
            (Action::Create(dest, snapshot), None)
                if !tx.has_document_history(&request.document_id).await? =>
            {
                Action::Create(dest, snapshot)
            }
            (Action::Edit(dest, parent, content), Some(doc)) if parent == doc.version => {
                Action::Edit(dest, doc, content)
            }
            (Action::Rename(dest, parent), Some(doc)) if parent == doc.version => {
                Action::Rename(dest, doc)
            }
            (Action::Delete(parent), Some(doc)) if parent == doc.version => Action::Delete(doc),
            _ => return conflict(&mut tx).await,
        };
        if let Action::Create(dest, _) | Action::Edit(dest, _, _) | Action::Rename(dest, _) =
            &action
            && !tx
                .path_available(&dest.path, &dest.key, &request.document_id)
                .await?
        {
            return conflict(&mut tx).await;
        }
        Ok(Precondition::Ready(Upload {
            action,
            request,
            permit,
        }))
    }

    async fn replay_response(
        &self,
        tx: &mut VaultRead<'_>,
    ) -> Result<Option<DocumentUpdateResponse>, SyncServerError> {
        let Some((event, fingerprint)) =
            tx.find_event_by_request_id(self.request.request_id).await?
        else {
            return Ok(None);
        };
        if fingerprint != self.request.fingerprint {
            return Err(ErrorKind::ClientError
                .error(anyhow!("Request ID was reused with a different payload")));
        }
        let reply = match &self.action {
            Action::Delete(_) => DocumentUpdateResponse::Deleted {
                document_id: self.request.document_id,
                vault_update_id: event.event_id,
                state_tag: event.state_tag,
            },
            Action::Create(destination, _) | Action::Edit(destination, _, _) => {
                let meta = tx
                    .get_document_metadata_by_version(event.event_id)
                    .await?
                    .ok_or_else(|| {
                        ErrorKind::ServerError.error(anyhow!(
                            "Stored event does not match document content request"
                        ))
                    })?;
                DocumentUpdateResponse::Accepted {
                    document: VaultDocument::from_version(
                        destination.path.clone(),
                        event.event_id,
                        meta,
                    ),
                    state_tag: event.state_tag,
                }
            }
            Action::Rename(..) => {
                if let Some(current) = tx.get_current_document(&self.request.document_id).await?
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
}

impl Prepared {
    async fn write_if_current(
        self,
        tx: &mut WriteTransaction,
    ) -> Result<WriteOutcome, SyncServerError> {
        match self.check_preconditions(tx.queries()).await? {
            Precondition::Reply(reply) => Ok(WriteOutcome::Unchanged(reply)),
            Precondition::Ready(checked) => checked.write(tx).await,
        }
    }
}

impl Upload<Vec<u8>, Vec<u8>, VaultDocument> {
    async fn write(self, tx: &mut WriteTransaction) -> Result<WriteOutcome, SyncServerError> {
        // Hold the upload permit until SQLite has buffered the row.
        let event = tx
            .allocate_event(self.request.request_id, &self.request.fingerprint)
            .await?;
        let vault_update_id = event.event_id;
        let state_tag = event.state_tag;

        let (document, path_key) = match self.action {
            Action::Create(destination, content) | Action::Edit(destination, _, content) => {
                let document = VaultDocument {
                    document_id: self.request.document_id,
                    path: destination.path,
                    version: vault_update_id,
                    content_version: vault_update_id,
                    updated_date: time::OffsetDateTime::now_utc(),
                    user_id: self.request.user_id,
                    device_id: self.request.device_id,
                    content_size: content.len(),
                };
                tx.insert_document_version(&document, &content).await?;
                // Release the decoded buffer before waiting for durable commit.
                drop(content);
                (document, destination.key)
            }
            Action::Rename(destination, mut current) => {
                current.path = destination.path;
                current.version = vault_update_id;
                (current, destination.key)
            }
            Action::Delete(_) => {
                tx.delete_current_document(&self.request.document_id)
                    .await?;
                return Ok(WriteOutcome::Commit {
                    head: vault_update_id,
                    reply: DocumentUpdateResponse::Deleted {
                        document_id: self.request.document_id,
                        vault_update_id,
                        state_tag,
                    },
                });
            }
        };

        tx.upsert_current_document(&document, &path_key).await?;
        Ok(WriteOutcome::Commit {
            head: vault_update_id,
            reply: DocumentUpdateResponse::Accepted {
                document,
                state_tag,
            },
        })
    }
}

async fn conflict<S, E>(tx: &mut VaultRead<'_>) -> Result<Precondition<S, E>, SyncServerError> {
    Ok(Precondition::Reply(DocumentUpdateResponse::Conflict {
        head_event_id: tx.get_latest_event_id().await?,
    }))
}
