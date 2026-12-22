use anyhow::anyhow;
use tracing::{debug, error};

use super::{Action, DocumentWriter, Upload};
use crate::{
    errors::{ErrorKind, SyncServerError},
    protocol::http::DocumentUpdateResponse,
    storage::{VaultRead, WriteTransaction},
    vault::document::VaultDocument,
    vault::ids::{VaultId, VaultUpdateId},
};

enum Precondition {
    Reply(DocumentUpdateResponse),
    Ready(Option<VaultDocument>),
}

enum WriteOutcome {
    Commit {
        head: VaultUpdateId,
        reply: DocumentUpdateResponse,
    },
    Unchanged(DocumentUpdateResponse),
}

impl DocumentWriter<'_> {
    pub async fn apply_document_update(
        self,
        vault: VaultId,
        upload: Upload,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        let mut tx = if let Some(tx) = self.database.try_write_existing(&vault).await? {
            tx
        } else {
            // Answer retries and conflicts without queuing behind a writer or
            // creating a database for a rejected first request.
            let mut read = self.database.create_readonly_transaction(&vault).await?;

            if let Precondition::Reply(reply) = upload.check_preconditions(read.queries()).await? {
                return Ok(reply);
            }

            drop(read);
            debug!(
                "Prepared document update {} for commit",
                upload.request.request_id
            );

            self.database.create_write_transaction(&vault).await?
        };

        match upload.write_if_current(&mut tx).await {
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

impl Upload {
    async fn check_preconditions(
        &self,
        mut tx: VaultRead<'_>,
    ) -> Result<Precondition, SyncServerError> {
        let request = &self.request;

        if tx
            .resolve_state_tag(&request.base_state_tag, self.parent.unwrap_or(0))
            .await?
            .is_none()
        {
            return conflict(&mut tx).await;
        }

        if let Some(reply) = self.replay_response(&mut tx).await? {
            return Ok(Precondition::Reply(reply));
        }

        let current = if let Some(parent) = self.parent {
            let current = tx.get_current_document(&request.document_id).await?;

            if current.as_ref().is_none_or(|doc| doc.version != parent) {
                return conflict(&mut tx).await;
            }

            current
        } else {
            // Every live or deleted document has a creation in its history.
            if tx.has_document_history(&request.document_id).await? {
                return conflict(&mut tx).await;
            }

            None
        };

        if let Action::Write(dest, _) | Action::Rename(dest) = &self.action
            && !tx
                .path_available(&dest.path, &dest.key, &request.document_id)
                .await?
        {
            return conflict(&mut tx).await;
        }

        Ok(Precondition::Ready(current))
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
            Action::Delete => DocumentUpdateResponse::Deleted {
                document_id: self.request.document_id,
                vault_update_id: event.event_id,
                state_tag: event.state_tag,
            },
            Action::Write(destination, _) => {
                let document = tx
                    .replay_content_write(event.event_id, &destination.path)
                    .await?
                    .ok_or_else(|| {
                        ErrorKind::ServerError.error(anyhow!(
                            "Stored event does not match document content request"
                        ))
                    })?;

                DocumentUpdateResponse::Accepted {
                    document,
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
                        head_event_id: tx.get_vault_head().await?.event_id,
                    }
                }
            }
        };

        Ok(Some(reply))
    }

    async fn write_if_current(
        self,
        tx: &mut WriteTransaction,
    ) -> Result<WriteOutcome, SyncServerError> {
        // A queued write may have lost the race since its read-only check.
        let current = match self.check_preconditions(tx.queries()).await? {
            Precondition::Reply(reply) => return Ok(WriteOutcome::Unchanged(reply)),
            Precondition::Ready(current) => current,
        };

        let event = tx
            .allocate_event(self.request.request_id, &self.request.fingerprint)
            .await?;
        let vault_update_id = event.event_id;
        let state_tag = event.state_tag;

        let (document, path_key) = match self.action {
            Action::Write(destination, content) => {
                let document = VaultDocument {
                    document_id: self.request.document_id,
                    path: destination.path,
                    version: vault_update_id,
                    content_version: vault_update_id,
                    updated_date: time::OffsetDateTime::now_utc(),
                    user_id: self.request.user_id,
                    device_id: self.request.device_id,
                    content_size: content.size,
                };

                tx.insert_document_version(&document, content.file).await?;
                (document, destination.key)
            }
            Action::Rename(destination) => {
                let mut current = current.expect("rename requires a checked parent");
                current.path = destination.path;
                current.version = vault_update_id;

                (current, destination.key)
            }
            Action::Delete => {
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

async fn conflict(tx: &mut VaultRead<'_>) -> Result<Precondition, SyncServerError> {
    Ok(Precondition::Reply(DocumentUpdateResponse::Conflict {
        head_event_id: tx.get_vault_head().await?.event_id,
    }))
}
