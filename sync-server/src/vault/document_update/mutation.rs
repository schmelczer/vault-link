use anyhow::anyhow;
use tracing::error;

use super::{Action, DocumentMutation, DocumentWriter, Precondition, Upload};
use crate::{
    errors::{ErrorKind, SyncServerError},
    protocol::http::DocumentUpdateResponse,
    storage::{VaultRead, WriteTransaction},
    vault::document::VaultDocument,
    vault::ids::{VaultId, VaultUpdateId},
};

impl DocumentWriter<'_> {
    pub(super) async fn commit(
        self,
        vault: VaultId,
        prepared: Upload<Vec<u8>>,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        let mut tx = self.database.create_write_transaction(&vault).await?;
        match prepared.write_if_current(&mut tx).await {
            Ok((Some(head), reply)) => {
                self.commit_and_notify(tx, vault, head).await?;
                Ok(reply)
            }
            outcome => {
                let rollback = tx.rollback().await;
                let (_, reply) = outcome?;
                rollback?;
                Ok(reply)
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

impl Upload<Vec<u8>> {
    async fn write_if_current(
        self,
        tx: &mut WriteTransaction,
    ) -> Result<(Option<VaultUpdateId>, DocumentUpdateResponse), SyncServerError> {
        // A concurrent request may have committed during decoding. Keep the permit
        // until SQLite has buffered the row, then release it before durable commit.
        match self.mutation.check_preconditions(tx.queries()).await? {
            Precondition::Reply(reply) => Ok((None, reply)),
            Precondition::Ready(current) => {
                let (head, reply) = self.mutation.write(tx, current, self.content).await?;
                Ok((Some(head), reply))
            }
        }
    }
}

impl DocumentMutation {
    pub(super) async fn check_preconditions(
        &self,
        mut tx: VaultRead<'_>,
    ) -> Result<Precondition, SyncServerError> {
        if !tx
            .contains_state_tag(&self.base_state_tag, self.parent.unwrap_or(0))
            .await?
        {
            return conflict(&mut tx).await;
        }
        if let Some(reply) = self.replay_response(&mut tx).await? {
            return Ok(Precondition::Reply(reply));
        }
        let current = tx.get_current_document(&self.document_id).await?;
        if current.as_ref().map(|doc| doc.version) != self.parent
            || (self.parent.is_none() && tx.has_document_history(&self.document_id).await?)
        {
            return conflict(&mut tx).await;
        }
        if let Action::Write(dest) | Action::Rename(dest) = &self.action
            && !tx
                .path_available(&dest.path, &dest.key, &self.document_id)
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
        let Some((event, fingerprint)) = tx.find_event_by_request_id(self.request_id).await? else {
            return Ok(None);
        };
        if fingerprint != self.fingerprint {
            return Err(ErrorKind::ClientError
                .error(anyhow!("Request ID was reused with a different payload")));
        }
        let reply = match &self.action {
            Action::Delete => DocumentUpdateResponse::Deleted {
                document_id: self.document_id,
                vault_update_id: event.event_id,
                state_tag: event.state_tag,
            },
            Action::Write(destination) => {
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
            Action::Rename(_) => {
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
        current: Option<VaultDocument>,
        content: Option<Vec<u8>>,
    ) -> Result<(VaultUpdateId, DocumentUpdateResponse), SyncServerError> {
        let event = tx
            .allocate_event(self.request_id, &self.fingerprint)
            .await?;
        let vault_update_id = event.event_id;
        let state_tag = event.state_tag;

        let (document, path_key) = match self.action {
            Action::Write(destination) => {
                let content = content.ok_or_else(|| anyhow!("Missing prepared content"))?;
                let document = VaultDocument {
                    document_id: self.document_id,
                    path: destination.path,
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
                (document, destination.key)
            }
            Action::Rename(destination) => {
                let mut current =
                    current.ok_or_else(|| anyhow!("Missing validated rename parent"))?;
                current.path = destination.path;
                current.version = vault_update_id;
                (current, destination.key)
            }
            Action::Delete => {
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

async fn conflict(tx: &mut VaultRead<'_>) -> Result<Precondition, SyncServerError> {
    Ok(Precondition::Reply(DocumentUpdateResponse::Conflict {
        head_event_id: tx.get_latest_event_id().await?,
    }))
}
