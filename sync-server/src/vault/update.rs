use anyhow::anyhow;
use sha2::{Digest, Sha256};
use tokio::sync::OwnedSemaphorePermit;
use tracing::{debug, error};

pub(crate) use super::content::StagedContent;
use super::{
    document::VaultDocument,
    ids::{DeviceId, DocumentId, UserId, VaultId, VaultUpdateId},
};
use crate::{
    errors::{ErrorKind, SyncServerError},
    presence::VaultHubs,
    protocol::http::{DocumentUpdateResponse, PutDocument},
    shutdown::ShutdownCoordinator,
    storage::{Database, VaultRead, WriteTransaction},
    utils::portable_path::{path_sort_key, validate_path},
};

#[cfg(test)]
mod tests;

fn request_fingerprint(
    document_id: DocumentId,
    parent: Option<VaultUpdateId>,
    path: Option<&str>,
    hash: Option<[u8; 32]>,
    restore_from: Option<VaultUpdateId>,
) -> anyhow::Result<[u8; 32]> {
    let operation = serde_json::to_vec(&(document_id, parent, path, hash, restore_from))?;

    Ok(Sha256::digest(operation).into())
}

/// Hold admission from the first byte through the write transaction.
#[derive(Debug)]
pub struct DocumentUpload {
    pub permit: OwnedSemaphorePermit,
    pub metadata: PutDocument,
    pub content: Option<StagedContent>,
}

#[derive(Debug)]
pub struct DocumentWriter<'a> {
    pub database: &'a Database,
    pub shutdown: &'a ShutdownCoordinator,
    pub hubs: &'a VaultHubs,
    pub trash_retention_days: u16,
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
enum ContentSource {
    Upload(StagedContent),
    Restore(VaultUpdateId),
}

#[derive(Debug)]
enum Action {
    Write(Destination, ContentSource),
    Rename(Destination),
    Delete,
}

#[derive(Debug)]
pub struct ValidatedUpload {
    action: Action,
    parent: Option<VaultUpdateId>,
    document_id: DocumentId,
    request_id: uuid::Uuid,
    fingerprint: [u8; 32],
    base_state_tag: String,
    user_id: UserId,
    device_id: DeviceId,
    _permit: OwnedSemaphorePermit,
}

impl DocumentUpload {
    pub fn validate(
        self,
        document_id: DocumentId,
        user_id: UserId,
    ) -> Result<ValidatedUpload, SyncServerError> {
        let Self {
            metadata,
            content,
            permit,
        } = self;
        let PutDocument {
            request_id,
            device_id,
            base_state_tag,
            parent_version_id: parent,
            path,
            restore_from,
        } = metadata;

        if device_id.trim().is_empty() {
            return Err(ErrorKind::ClientError.error(anyhow!("deviceId must not be empty")));
        }

        if parent.is_some_and(|id| id < 0) {
            return Err(
                ErrorKind::ClientError.error(anyhow!("parentVersionId must be non-negative"))
            );
        }

        if let Some(version) = restore_from
            && (version <= 0 || parent.is_some() || path.is_none() || content.is_some())
        {
            return Err(ErrorKind::ClientError.error(anyhow!(
                "restoreFrom requires a positive deletion version, new document, path and no file"
            )));
        }

        let fingerprint = request_fingerprint(
            document_id,
            parent,
            path.as_deref(),
            content.as_ref().map(StagedContent::hash),
            restore_from,
        )?;

        let source = content
            .map(ContentSource::Upload)
            .or_else(|| restore_from.map(ContentSource::Restore));

        let action = match (parent, path, source) {
            (None, None, _) => Err("Delete requires parentVersionId"),
            (_, None, Some(_)) => Err("Cannot provide content when deleting a document"),
            (None, Some(_), None) => Err("Creating a document requires content"),
            (_, Some(path), Some(file)) => Ok(Action::Write(Destination::parse(path)?, file)),
            (Some(_), Some(path), None) => Ok(Action::Rename(Destination::parse(path)?)),
            (Some(_), None, None) => Ok(Action::Delete),
        }
        .map_err(|message| ErrorKind::ClientError.error(anyhow!(message)))?;

        Ok(ValidatedUpload {
            action,
            parent,
            document_id,
            request_id,
            fingerprint,
            base_state_tag,
            user_id,
            device_id,
            _permit: permit,
        })
    }
}

enum Precondition {
    Reply(DocumentUpdateResponse),
    Ready(Option<VaultDocument>),
}

impl DocumentWriter<'_> {
    pub async fn apply(
        self,
        vault: VaultId,
        upload: ValidatedUpload,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        let mut tx = if let Some(tx) = self.database.try_write_existing(&vault).await? {
            tx
        } else {
            // Answer retries and conflicts without queuing behind a writer or
            // creating a database for a rejected first request.
            let mut read = self.database.create_readonly_transaction(&vault).await?;

            if let Precondition::Reply(reply) = upload
                .check_preconditions(read.queries(), self.trash_retention_days)
                .await?
            {
                return Ok(reply);
            }

            drop(read);
            debug!("Prepared document update {} for commit", upload.request_id);

            self.database.create_write_transaction(&vault).await?
        };

        // A queued writer may have lost the race since its read-only check.
        let result = match upload
            .check_preconditions(tx.queries(), self.trash_retention_days)
            .await
        {
            Ok(Precondition::Reply(reply)) => {
                tx.rollback().await?;
                return Ok(reply);
            }
            Ok(Precondition::Ready(current)) => {
                upload
                    .write(&mut tx, current, self.trash_retention_days)
                    .await
            }
            Err(error) => Err(error),
        };

        match result {
            Ok((head, reply)) => {
                self.commit_and_notify(tx, vault, head).await?;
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

impl ValidatedUpload {
    async fn check_preconditions(
        &self,
        mut tx: VaultRead<'_>,
        retention_days: u16,
    ) -> Result<Precondition, SyncServerError> {
        let required_version = match &self.action {
            Action::Write(_, ContentSource::Restore(deleted)) => *deleted,
            _ => self.parent.unwrap_or(0),
        };

        if tx
            .resolve_state_tag(&self.base_state_tag, required_version)
            .await?
            .is_none()
        {
            return conflict(&mut tx).await;
        }

        if tx.is_cancelled(self.request_id).await? {
            return conflict(&mut tx).await;
        }

        if let Some(reply) = self.replay_response(&mut tx).await? {
            return Ok(Precondition::Reply(reply));
        }

        if let Action::Write(_, ContentSource::Restore(deleted)) = &self.action
            && !tx.can_restore(*deleted, retention_days).await?
        {
            return conflict(&mut tx).await;
        }

        let current = if let Some(parent) = self.parent {
            let current = tx.get_current_document(&self.document_id).await?;

            if current.as_ref().is_none_or(|doc| doc.version != parent) {
                return conflict(&mut tx).await;
            }

            current
        } else {
            // Every live or deleted document has a creation in its history.
            if tx.has_document_history(&self.document_id).await? {
                return conflict(&mut tx).await;
            }

            None
        };

        if let Action::Write(dest, _) | Action::Rename(dest) = &self.action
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
            Action::Write(..) | Action::Rename(..) => {
                if let Some(current) = tx.get_current_document(&self.document_id).await?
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

    async fn write(
        self,
        tx: &mut WriteTransaction,
        current: Option<VaultDocument>,
        retention_days: u16,
    ) -> Result<(VaultUpdateId, DocumentUpdateResponse), SyncServerError> {
        let event = tx
            .allocate_event(self.document_id, self.request_id, &self.fingerprint)
            .await?;
        let vault_update_id = event.event_id;
        let state_tag = event.state_tag;

        let (document, path_key) = match self.action {
            Action::Write(destination, content) => {
                let updated_date = time::OffsetDateTime::now_utc();
                let (content_size, content_hash) = match &content {
                    ContentSource::Upload(upload) => (upload.size, hex::encode(upload.hash())),
                    ContentSource::Restore(deleted) => {
                        tx.restore_version(
                            *deleted,
                            vault_update_id,
                            updated_date,
                            &self.user_id,
                            &self.device_id,
                        )
                        .await?
                    }
                };

                let document = VaultDocument {
                    document_id: self.document_id,
                    path: destination.path,
                    version: vault_update_id,
                    content_version: vault_update_id,
                    updated_date,
                    user_id: self.user_id,
                    device_id: self.device_id,
                    content_size,
                    content_hash,
                };

                if let ContentSource::Upload(upload) = content {
                    tx.insert_document_version(&document, upload.file).await?;
                }

                (document, destination.key)
            }
            Action::Rename(destination) => {
                let mut current = current.expect("rename requires a checked parent");
                current.path = destination.path;
                current.version = vault_update_id;

                (current, destination.key)
            }
            Action::Delete => {
                tx.delete_current_document(
                    &self.document_id,
                    vault_update_id,
                    &self.user_id,
                    &self.device_id,
                    retention_days,
                )
                .await?;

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
        head_event_id: tx.get_vault_head().await?.event_id,
    }))
}
